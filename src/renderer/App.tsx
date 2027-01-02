import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactElement } from 'react'
import type {
  AuthzPendingPush,
  AuthzResolvedPush,
  BashOutputResultDTO,
  HostProbeResult,
  HostStatusPush,
  ModelMetaDTO,
  AskQuestion,
  AttachmentRowDTO,
  BrowserHitlPush,
  CapabilityEntryDTO,
  QuestionPendingPush,
  QuestionAnswerInput,
  QuestionResolvedPush,
  RepoWikiPageDTO,
  SessionDeltaPush,
  SessionEventDTO,
  SessionEventPush,
  SessionSearchHit,
  SessionSearchResult,
  SessionInfo,
  SessionPolicyDTO,
  SessionRuntimeState,
  SessionUsageResult,
  UpdateStatusPush,
  WorkspaceInfo,
  NotExecutedTurn,
  FileSecurityState,
  CommandSecurityState,
} from '../shared/ipc-contract'
import { summarizeWorkbenchSecurity } from '../shared/workbench-context'
import type { WorkbenchContextBarProps } from './WorkbenchContextBar'
import { ABORTED_AT_LABEL, failureKindLabel, FAILURE_STATUS_DELAY_MS, failureStatusLine, turnFailureView } from '../shared/failure-kinds'
import { COMPACTION_THRESHOLD_PCT } from '../shared/compaction-policy'
import { settlementRow, type SettlementLite } from '../shared/settlement-rows'
import { browserRow } from '../shared/browser-rows'
import { blockedHint, isReasoningLevelAllowed, type ReasoningLimitsDTO } from '../shared/reasoning-limits'
import { formatCommandRule, formatCommandRulesHeading } from '../shared/authzCardRules'
import { authzDecisionLineText, newAuthzDecisionCursor, noteAuthzDecision, takeAuthzDenialReason } from './authz-reason'
import { activeTurnOf, addPendingCard, optimisticRunningTurn, runtimeIsNewer, settleOpenRuntime, type RuntimeFlightEntry, type RuntimeVersion } from './session-runtime'
import { alignProjection, createProjectionStore, type ProjectionStore } from './session-projection'
import { createOpenLifecycle, type OpenLifecycle } from './session-open-lifecycle'
import { AuditView } from './views/AuditView'
import { CapabilityView } from './views/CapabilityView'
import { DashView } from './views/DashView'
import { McpView } from './views/McpView'
import { MemoryView } from './views/MemoryView'
import { PersonalizationView } from './views/PersonalizationView'
import { RepoWikiView } from './views/RepoWikiView'
import { DeployView } from './views/DeployView'
import { PluginsView } from './views/PluginsView'
import { SecurityView } from './views/SecurityView'
import { SettingsView } from './views/SettingsView'
import { FileViewer, type ViewerTarget } from './FileViewer'
import { LineagePanel } from './LineagePanel'
import { forkPointFromEvents, type ForkPoint } from './lineage'
import { resolveViewerPath } from '../shared/file-preview'
import { taskRowsFrom, formatDuration, subagentActiveOf, type TaskRow } from './task-rows'
// 0.24.0 批 A（ZS-1/2/3）：队列横幅三态 / 已撤回回合派生 / 失败回合重发数据源——纯函数（链即真值）
import { failedTurnRetryOf, queueBannerOf, queuedEntriesOf, retractedTurnsOf, type QueueBanner } from './queue-rows'
// 0.25.0 批 B（ZS-4 ~ ZS-8 / ZS-17②）：消息流阅读面——行模型 / 流式节流 / 行组织 / 聊天流组件（逻辑全在纯函数模块）
import type { BashExitFact, ChatItem, FailActions, ToolCard } from './chat-items'
import { createDeltaThrottle, type DeltaThrottle } from './stream-throttle'
import {
  CHAT_WINDOW_TURNS,
  FOLLOW_BOTTOM_PX,
  callIdOfAuthzId,
  countTurns,
  followInitialState,
  followOnScroll,
  followOnSend,
  groupToolRuns,
  keepTurnsForSeq,
  lastSeenSeqOf,
  newContentIndex,
  unreadCount,
  windowStartIndex,
  type FollowState,
} from './chat-flow'
import { ChatStream, ChatTickContext, RunProgressContext, type ChatStreamActions } from './ChatStream'
// 0.26.0 批 C（ZS-9 / ZS-10 + C3~C5）：输入区四件 / 快捷键 / 会话内查找 / 问题地图 / 斜杠命令——纯函数面
import {
  DRAFT_KEY_PREFIX,
  clearDraft,
  collectAttachPaths,
  draftKey,
  enterDecision,
  historyDown,
  historyExit,
  historyInitial,
  historyUp,
  inputHeight,
  readDraft,
  shouldArmHistory,
  userHistoryTexts,
  writeDraft,
  type DropFile,
  type HistoryState,
} from './input-area.ts'
import { allowedInEditable, matchAction, readBindings, type Combo, type KeyAction } from './keybindings.ts'
import { questionMapOf, searchChatItems, type QuestionEntry, type SearchHit } from './chat-search.ts'
import { filterSlashCommands, slashQuery, type SlashCommand } from './slash-commands.ts'
import { compactAvailability, compactFactOf, compactLineText, mergedSuffix } from './compact-view.ts'
import type { KV } from './kv.ts'
// CR-2 可读进度（设计 §6.9 ~ §6.11）：检查点行 / Run 段头 / 续轮细分隔线 / 状态面板取数与文案——纯函数面
// CR-3：收尾行 / 止损行（文案同源）/ 止损动作条的链尾判定
import {
  activityView,
  budgetAmber,
  budgetPct,
  checkpointRowOf,
  checkpointRowText,
  contFactOf,
  continuationLineText,
  progressSummary,
  resumedMaxSteps,
  runHeadText,
  runHeadView,
  runsOf,
  runTurnsOf,
  sourceTurnUsage,
  stopAtTail,
  stopFactOf,
  wrapupFactOf,
  wrapupRowText,
  type RunHead,
} from './run-progress.ts'
import { CONTINUE_RUN_PROMPT, CONTINUE_WITH_GAPS_PROMPT } from '../shared/run-prompts.ts'

/**
 * S2 会话主旅程（渲染薄皮，逻辑下沉宿主——D-S2-1 事件级流式：屏幕上每个字都来自
 * 落链事件；1.19.0 起生成中的临时增量除外——内核脱敏后的流式渲染提示，assistant
 * 事件到达即收口清零，收敛后仍以落链事件为唯一事实源）。授权 120s 倒计时仅展示口径，
 * 超时判定真值在内核——D-S2-5）。
 * 错误呈现纪律：任何 Promise 拒绝落红条全文展示（fail-visible，禁静默吞错）。
 * S5：布局对齐原型 v0.5——左栏三段式（导航/列表/底部）+ 输入区右下聚类
 * [上下文用量片][模型片][发送]（用量片 = 圆环+读数一体，读数免点击可见；模型片 = 长 id 截断+思考程度徽标）
 * + 模型菜单（搜索/分组/✓/★默认）+ 模型池状态与降级横幅（fail-visible）。
 */

/** 1.19.0：流式增量缓冲（按 turn 归组——assistant/turnEnd 事件到达即清零该 turn） */
/** v0.9.0：StreamBuf/thinkingRowsFrom 迁纯函数模块（stream-thinking——可测面）；v0.20.0 thinkingTurnsFrom；
 *  0.25.0（ZS-7）thinkingRowsForDisplay——思考行展示口径（ON 按响应轮分段 / OFF turn 级聚合原样） */
import { thinkingRowsForDisplay, type StreamBuf } from './stream-thinking'
import { todoRowsFrom, type TodoState } from './todo-rows'
import { taskPanelExpandedOf } from './panel-expand.ts'
import { generatedFilesOf, pathKey, sortForDisplay } from './generated-files.ts'
import { changeStatsOf, changesByTurn, fileChangesOf } from './file-changes.ts'
import { SessionChangesModal } from './ChangesList'
import { ProducedPane } from './ProducedPane'
import { WorkspaceFilePanel } from './WorkspaceFilePanel'
import { NAV_GROUP_LABEL, readNavGroupCollapsed, toggleNavGroup, writeNavGroupCollapsed, type NavGroupId } from './workbench-nav'
// 0.29.0 批 D：会话列表派生 / 阅读位持久化 / 系统通知裁决 / 子链只读视图
// 2026-12-21 会话区布局：每个会话显示最新更新日期（最后更新时刻 / 短标签 / 完整时刻）
import { archivedSessions, BADGE_LABEL, childChainLabel, childrenOf, formatFullTime, formatSessionTime, sessionBadges, sessionUpdatedAt, topLevelSessions, wsHeadSummary, type SessionBadge, type SessionSort } from './session-list.ts'
import { isUnread, loadSeen, SEEN_KEY_PREFIX, seenKey, writeSeen, type KVEnumerable } from './session-seen.ts'
import { createNotifyMemory, notifyTextOf, readNotifyEnabled, shouldNotify, writeNotifyEnabled, type NotifyKind, type NotifyMemory } from './notifications.ts'
import { ChainView, type ChainViewState } from './ChainView'
// 0.32.0 翻案⑧：子链实时视图归并器（纯函数）+ 任务行尾部输出（纯函数）
import { applyChainDelta, applyChainEvent, CHAIN_LIVE_MAX_ALIGN, chainRunningOf, initChainLive, markChainAlignFailed, markChainError, seedChainLive, setChainFollow } from './chain-live.ts'
import { reduceSubagentTail, tailCountText, tailLineOf, type SubagentTail } from './subagent-tail.ts'
import type { DeliveryPush, NavigateSessionPush } from '../shared/ipc-contract'
// 0.33.0 会话窗口 P0（0.33 壳）：会话头 / View tabs / 右栏统一停靠面 / 空会话 Hero / 过程折叠档位
import { ChatHeader } from './ChatHeader'
import { RightDock } from './RightDock'
import { SessionFilesView } from './SessionFilesView'
import { EmptySessionHero } from './EmptySessionHero'
import { DEFAULT_COLLAPSE_TIMING, DEFAULT_FOLD_MODE, type CollapseTiming, type FoldMode } from './chat-fold.ts'
import { DEFAULT_SESSION_WINDOW_PREFS, readSessionWindowPrefs, writeSessionWindowPrefs, type SessionView, type SessionWindowPrefs } from './session-window.ts'
import {
  EMPTY_DOCK,
  activateDockTab,
  activeDockTabOf,
  changesTab,
  closeDockTab,
  filesTab,
  fileTab,
  isDockTabShown,
  isDockVisible,
  lineageTab,
  openDockTab,
  planTab,
  producedTab,
  readDock,
  subchainTab,
  toggleDockCollapsed,
  toggleDockFullscreen,
  writeDock,
  type DockState,
  type DockTab,
} from './right-dock.ts'
// 0.34.0 P2-10 / P2-11：外壳响应式（侧栏折叠调宽 / 断点 / 右栏 push|fullscreen 约束）+ 渲染层最小 registry
import {
  SIDEBAR_DEFAULT_WIDTH,
  clampSidebarWidth,
  computeShellLayout,
  readDockWidth,
  readSidebarCollapsed,
  readSidebarWidth,
  writeDockWidth,
  writeSidebarCollapsed,
  writeSidebarWidth,
} from './shell-layout.ts'
import {
  getConversationView,
  getHeaderAction,
  listExtraConversationViews,
  listHeaderActions,
  subscribeUiRegistry,
  uiRegistryVersion,
} from './ui-registry.ts'
// 0.34.0 P1：会话列表增强 / Composer 原子引用与队列 / 消息操作 / Plan 模式与导出
import {
  ARCHIVE_FILTER_KEY,
  ARCHIVE_FILTER_LABEL,
  applyWaterline,
  contentHitIdSet,
  filteredSessionGroups,
  nextArchiveFilter,
  normalizeArchiveFilter,
  normalizeSortMode,
  readManualOrders,
  reorderSessionIds,
  sessionHoverInfo,
  sortSessionsMode,
  writeManualOrders,
  type ArchiveFilter,
  type SessionSortMode,
} from './session-list-p1.ts'
import {
  addComposerRef,
  composeSendText,
  deliveryModeLabel,
  makeRef,
  normalizeDeliveryMode,
  readComposerRefs,
  readDeliveryMode,
  removeComposerRef,
  writeComposerRefs,
  writeDeliveryMode,
  type ComposerRef,
  type DeliveryMode,
} from './composer-refs.ts'
import { readFeedback, writeFeedback, type FeedbackVote } from './message-feedback.ts'
import { turnUsageOf } from './turn-usage.ts'
import { applyPlanMode, PLAN_APPROVE_TEXT, readPlanDoc, readPlanMode, writePlanDoc, writePlanMode, type PlanDoc } from './plan-mode.ts'
import { buildSessionMarkdown, buildSessionZip, exportFileName } from './session-export.ts'
import { QueueDock, type LocalQueuedItem } from './QueueDock'
import { PlanPane } from './PlanPane'
import { QuestionTimer } from './QuestionTimer'

/** T-FV：内置文件三工具（toolcard 目标路径可点开查看器的工具面） */
const FS_TOOLS = new Set(['fs_read', 'fs_write', 'fs_delete'])

const fmtTok = (n: number | null): string =>
  n == null ? '—' : n >= 10000 ? (n / 1000).toFixed(1) + 'k' : String(n)

/** T-FV：叙事行只显文件名（路径值不打印——路径本体在链上 payload，屏面留痕同原型 sys-note 口径） */
const baseNameOf = (p: string): string => p.split(/[\\/]/).pop() || p

function argsPreview(args: unknown): string {
  const p = args as Record<string, unknown> | null
  const path = p?.['path']
  if (typeof path === 'string') return path
  // v0.20.0：todo_write 卡预览（JSON blob 是噪声——条目数即语义；清单本体在待办面板投影）
  const todos = p?.['todos']
  if (Array.isArray(todos)) return `待办清单全量覆写（${todos.length} 项）`
  // v0.20.0：ask_user 卡预览（问题本体在提问卡/审计页——工具卡只留计数）
  const questions = p?.['questions']
  if (Array.isArray(questions)) return `提问 ${questions.length} 问（等待作答）`
  // F-P5（0.21.1）：无参工具卡（fileviewer_get_view 等零参面——「目标 {}」噪声收口）
  if (!p || typeof p !== 'object' || Object.keys(p).length === 0) return '（无参数）'
  return JSON.stringify(p).slice(0, 80)
}

/** v0.20.0 提问卡草稿态（requestId → 逐问选择/自由输入/附注；纯渲染层 UI 态不落链） */
interface AskDraft {
  selected: Record<number, string[]>
  other: Record<number, string>
  note: Record<number, string>
}
const EMPTY_ASK_DRAFT: AskDraft = { selected: {}, other: {}, note: {} }

/** 逐问必答判据（提交门——选项命中或自由输入至少其一） */
function askAllAnswered(card: QuestionPendingPush, draft: AskDraft): boolean {
  return card.questions.every((_, qi) => (draft.selected[qi]?.length ?? 0) > 0 || (draft.other[qi] ?? '').trim().length > 0)
}

/** S5（D-S5-4）：模型清单项——分组呈现（内置元数据表 / 池端点） */
interface ModelOption {
  id: string
  group: string
  contextWindow: number | null
  thinking: 'none' | 'model-level' | null
}

/** 池降级事件（routing/decide——fail-visible 横幅数据源） */
interface RoutingEvent {
  seq: number
  selected: string | null
  reason: string
  retries: number
}

/** T-24：当轮活跃能力引用集（引用态扫描——与宿主 session-handle 同口径：add/remove 链序收敛） */
function activeCapabilityRefs(events: SessionEventDTO[]): string[] {
  const state = new Map<string, boolean>()
  for (const e of events) {
    if (e.kind !== 'system') continue
    const m = e.meta as Record<string, unknown> | null
    if (!m || m['injection'] !== 'capability') continue
    if (m['op'] !== 'add' && m['op'] !== 'remove') continue
    state.set(String(m['refId']), m['op'] === 'add')
  }
  return [...state.entries()].filter(([, on]) => on).map(([id]) => id)
}

/** RW-2：当轮活跃 wiki 页面引用集（ref-state wiki-page 家族镜像——refId = wiki:<pageId>） */
function activeWikiPageRefs(events: SessionEventDTO[]): string[] {
  const state = new Map<string, boolean>()
  for (const e of events) {
    if (e.kind !== 'system') continue
    const m = e.meta as Record<string, unknown> | null
    if (!m || m['injection'] !== 'wiki-page') continue
    if (m['op'] !== 'add' && m['op'] !== 'remove') continue
    state.set(String(m['refId']), m['op'] === 'add')
  }
  return [...state.entries()].filter(([, on]) => on).map(([id]) => id)
}

/** @提及引用触发形态：输入以 @query 结尾（query 允许空——刚敲下 @ 即弹菜单） */
const MENTION_RE = /@([a-zA-Z0-9_-]*)$/

/** T-25：会话附件态（file/attach + file/attach-remove 链序收敛——与宿主同口径） */
function activeAttachments(events: SessionEventDTO[]): AttachmentRowDTO[] {
  const state = new Map<string, AttachmentRowDTO>()
  for (const e of events) {
    if (e.kind !== 'system') continue
    const p = e.payload as Record<string, unknown> | null
    if (!p) continue
    if (p['type'] === 'file/attach') {
      state.set(String(p['path']), {
        path: String(p['path']),
        mode: p['mode'] === 'fulltext' ? 'fulltext' : 'path-ref',
        size: Number(p['size'] ?? 0),
        mime: String(p['mime'] ?? ''),
      })
    } else if (p['type'] === 'file/attach-remove') {
      state.delete(String(p['path']))
    }
  }
  return [...state.values()]
}

/**
 * 批 B（0.23.0 / S-03）：打开在途日志——请求发出到响应落地之间到达的快照与卡片增删按到达序记下
 * （仅记目标会话）。纯函数入 ref：订阅 effect 只挂载一次，禁捕获过期闭包态。
 */
function flightRecord(
  ref: { current: { key: string; log: RuntimeFlightEntry[] } | null },
  ident: { workspaceId: string; sessionId: string },
  entry: RuntimeFlightEntry,
): void {
  const f = ref.current
  if (f && f.key === ident.workspaceId + '::' + ident.sessionId) f.log.push(entry)
}

/**
 * @param runningTurnId 运行中回合（批 C / S-06：运行时快照 activeTurnId——权威；不再由
 *        「busy 时 seq 最靠前的未闭合 user」推断：续跑中的 T2 会被标成待执行）；undefined = 无运行回合
 * @param runHeads 多轮 Run 的段头表（CR-2：runsOf 的同一份派生——调用方按 events memo，分组 Run 维度共用）
 */
function buildChatItems(events: SessionEventDTO[], runningTurnId: string | undefined = undefined, showThinking = true, runHeads: ReadonlyMap<number, RunHead> = new Map()): { items: ChatItem[]; routing: RoutingEvent[] } {
  const items: ChatItem[] = []
  const cards = new Map<string, ToolCard>()
  const routing: RoutingEvent[] = []
  // S6（D-S6-6）：待执行判定 = user 事件其 turnId 无 turnEnd（引导排队消息——turnEnd 到达即消隐）
  const closed = new Set(events.filter((e) => e.kind === 'turnEnd').map((e) => e.turnId))
  // 0.24.0（ZS-2）：已撤回的排队回合不算待执行（永不执行——行面置灰标「已撤回」，动作钮不给）
  const retracted = retractedTurnsOf(events)
  const pendingTurnIds = new Set(
    events
      .filter((e) => e.kind === 'user' && !closed.has(e.turnId) && !retracted.has(e.turnId) && /^T\d+$/.test(e.turnId))
      .map((e) => e.turnId),
  )
  // 执行中的 turn 不是「排队」：运行中回合的消息不挂待执行徽标（徽标语义 = 引导排队；
  // 此前 T1 自身也挂徽标，S6 终验③ 实测量到 3 条而非 2 条）
  // v0.9.0（D-SD4）：thinking 叙事 chip——同 turn 聚合（内核一块一事件）；v0.20.0 双态：
  // 开关 ON = 可折叠思考块（原文自链聚合——用户显式选择的展示面）；OFF = 主面零原文
  // （D-C1 掩蔽纪律面——chip 只显计数，点击跳审计页看原文）
  // 0.25.0（ZS-7）：思考行展示口径换 thinkingRowsForDisplay——ON 按响应轮分段（每段自带耗时）/
  // OFF 回落 turn 级聚合（thinkingTurnsFrom 同构——掩蔽态逐字节不变）
  const thinkRowByFirstSeq = new Map(thinkingRowsForDisplay(events, showThinking).map((r) => [r.firstSeq, r]))
  // 0.25.0（ZS-5）：bash 后台任务 → 启动它的工具卡（bash/exit 叙事后到——退出事实回填到卡上，主面不出行）
  const cardsByTask = new Map<string, ToolCard[]>()
  // 0.37.0（清单 F2 a / b）：授权留痕 → 决策行原因 / 被拒工具卡的原因（最近一条决策，授权中间结果到达时消费）
  const authzCursor = newAuthzDecisionCursor()
  for (const [i, e] of events.entries()) {
    const payload = e.payload
    const p = (payload ?? {}) as Record<string, unknown>
    if (e.kind === 'user') {
      // 0.13.0（Z-1 / D-Z13-3）：user 行携带链 seq（fork 入口绑定链 seq 非显示序——R-3 防错位）
      // 0.24.0（ZS-2）：携带 turnId（排队行【撤回】【编辑】入口锚点）与已撤回态（置灰标——原文留链可审计）
      const isRetracted = retracted.has(e.turnId)
      // CR-2：续轮 user 事件（meta.source = continuation）= 段内细分隔线；多轮 Run 的首轮首条 user 行挂段头
      const cont = contFactOf(e)
      const runHead = runHeads.get(e.seq)
      items.push({
        kind: 'msg',
        role: 'user',
        text: String(payload ?? ''),
        pending: (pendingTurnIds.has(e.turnId) && e.turnId !== runningTurnId) || undefined,
        seq: e.seq,
        turnId: e.turnId,
        ...(isRetracted ? { retracted: true } : {}),
        ...(cont ? { cont } : {}),
        ...(runHead ? { runHead } : {}),
      })
    } else if (e.kind === 'assistant') {
      // 0.25.0（ZS-8 / ZS-17）：行携带链 seq——稳定 key + 按 turn 分段 memo 的判据
      items.push({ kind: 'msg', seq: e.seq, role: 'agent', text: String(payload ?? '') })
    } else if (e.kind === 'thinking') {
      const row = thinkRowByFirstSeq.get(e.seq)
      if (row) {
        if (showThinking) {
          items.push({ kind: 'think', seq: row.firstSeq, turnId: row.turnId, text: row.text, chars: row.chars, blocks: row.blocks, durationMs: row.durationMs })
        } else {
          items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `已思考 ~${row.chars} 字 · ${row.blocks} 块（原文审计可见）`, auditJump: true })
        }
      }
      // 非 firstSeq 的 thinking 事件 = 同 turn 后续块（聚合已并入同 turn 块）——零行
    } else if (e.kind === 'routing') {
      // S5（D-S5-1）：模型池路由决策——降级 fail-visible（禁静默换模型）
      routing.push({ seq: e.seq, selected: p['selected'] as string | null, reason: String(p['reason'] ?? '?'), retries: Number(p['retries'] ?? 0) })
      if (p['reason'] === 'fallback' || p['reason'] === 'exhausted') {
        items.push({
          seq: e.seq,
          kind: 'line',
          tone: 'warn',
          text:
            p['reason'] === 'exhausted'
              ? `模型池全部候选不可用（重试 ${String(p['retries'] ?? 0)} 次）——本轮已停止`
              : `模型池降级 → ${String(p['selected'] ?? '?')}（fallback · 重试 ${String(p['retries'] ?? 0)}——routing/decide 已落链）`,
        })
      }
    } else if (e.kind === 'toolCall') {
      const callId = String(p['id'] ?? '')
      const tool = String(p['tool'] ?? '?')
      const rawArgs = p['args'] as Record<string, unknown> | null | undefined
      const rawPath = rawArgs?.['path']
      const args = p['args']
      const card: ToolCard = {
        callId,
        tool,
        // 0.25.0（ZS-5）：参数本体留给按工具分派的摘要面（argsPreview 维持旧口径——args 展开行不变）
        args: args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : null,
        argsPreview: argsPreview(args),
        ...(FS_TOOLS.has(tool) && typeof rawPath === 'string' ? { argsPath: rawPath } : {}),
        authz: null,
        result: null,
        error: null,
        seq: e.seq,
        turnId: e.turnId,
        callTs: e.ts,
        running: false,
      }
      cards.set(callId, card)
      items.push({ kind: 'tool', seq: e.seq, card })
    } else if (e.kind === 'toolResult') {
      const callId = String(p['id'] ?? '')
      const card = cards.get(callId)
      if (!card) continue
      if (p['error'] === 'authorization-denied' && p['granted'] !== undefined) {
        // 内核授权决策留痕（先落日志后放行）——执行结果另有 toolResult
        card.authz = p['granted'] === true ? 'granted' : 'denied'
        // 0.37.0（清单 F2 b）：授权拒绝的原因——取紧邻其前的授权留痕（批准放行不出原因；无决策不猜）
        const why = takeAuthzDenialReason(authzCursor, p['granted'])
        if (why !== undefined) card.authzReason = why
        if (p['granted'] !== true) card.error = '授权拒绝（authorization-denied）'
      } else if (p['error'] === 'authorization-denied') {
        const why = takeAuthzDenialReason(authzCursor, false)
        if (why !== undefined) card.authzReason = why
        card.error = '授权拒绝（authorization-denied）'
      } else if (typeof p['error'] === 'string') {
        card.error = p['error']
        // 0.25.0（ZS-5）：恢复层补记（payload.recovered——内核 pairToolCalls 配对补的「结果不明」，非失败）
        if (p['recovered'] === true) card.recovered = true
      } else if (p['result'] !== undefined) {
        // v0.20.0：ask_user 回执特化（JSON blob 是噪声——作答明细在审计页/提问卡留痕）
        if (card.tool === 'ask_user' && typeof p['result'] === 'object' && p['result'] !== null) {
          const r = p['result'] as { answered?: boolean; answers?: unknown[] }
          card.ask = { answered: r.answered === true, count: Array.isArray(r.answers) ? r.answers.length : 0 }
          card.result = r.answered === true ? `已作答（${r.answers?.length ?? 0} 问——明细见审计页）` : '未答（回合中断/会话关闭）'
        } else {
          card.result = JSON.stringify(p['result'])
          // 0.30.0 批 E（ZS-16）：fs_write / fs_delete 成功 → 变更锚（「查看变更」入口；kind 与 file-changes 派生同口径）
          if ((card.tool === 'fs_write' || card.tool === 'fs_delete') && p['result'] != null && typeof p['result'] === 'object' && (p['result'] as { ok?: unknown }).ok === true) {
            const r = p['result'] as { backup?: unknown }
            card.change = { seq: e.seq, kind: card.tool === 'fs_delete' ? 'delete' : r.backup != null && typeof r.backup === 'object' && typeof (r.backup as { path?: unknown }).path === 'string' ? 'modify' : 'create' }
          }
          // 0.25.0（ZS-5）：bash 后台任务登记（退出事实由 bash/exit 叙事回填）
          if (card.tool === 'bash_run') {
            const taskId = (p['result'] as { taskId?: unknown } | null)?.['taskId']
            if (typeof taskId === 'string' && taskId.length > 0) {
              card.bgTaskId = taskId
              const list = cardsByTask.get(taskId)
              if (list) list.push(card)
              else cardsByTask.set(taskId, [card])
            }
          }
        }
      }
    } else if (e.kind === 'turnEnd' && e.turnId.startsWith('authz:')) {
      // 内核授权审计事件（AuthzService #commit）——按 turnId 前缀区分，不当真 turn 收口。
      // 0.25.0（ZS-6）：策略自动放行（APPROVED · decidedBy=policy）打 autoAuthz 标——并入所在工具段随组折叠
      // （默认安全策略下逐卡一条，不并入则分组在真实会话里零触发）；人工 / 超时 / 拒绝的决策行留在外面照常可见
      const decision = String(p['decision'] ?? '')
      const by = String(p['decidedBy'] ?? '')
      // 0.37.0（清单 F2 a / b）：决策事实——DENIED / EXPIRED 的决策行附原因；同时留给紧随其后的授权中间结果
      const decisionMeta = (e.meta ?? {}) as Record<string, unknown>
      const fact = { decision, decidedBy: by, reason: typeof decisionMeta['reason'] === 'string' ? decisionMeta['reason'] : null, note: typeof p['note'] === 'string' && p['note'] ? p['note'] : null }
      noteAuthzDecision(authzCursor, fact)
      // 0.25.0（2026-12-13 裁决）：人工批准回写到对应工具卡——含它的工具段保持展开到回合结束
      // （决策行本身仍留在段外照常可见；按 decision / decidedBy 事实判，不靠文案）
      if (decision === 'APPROVED' && by === 'user') {
        const approved = cards.get(callIdOfAuthzId(e.turnId) ?? '')
        if (approved) approved.userApproved = true
      }
      items.push({ seq: e.seq, kind: 'line', tone: decision === 'APPROVED' ? 'ok' : 'warn', text: authzDecisionLineText(decision, by, e.turnId.slice(6, 26), fact), ...(decision === 'APPROVED' && by === 'policy' ? { autoAuthz: true } : {}) })
    } else if (e.kind === 'turnEnd') {
      // CR-2（R4 断点改判）：Run 中间轮的 error/max-steps 紧随同源续轮预约 = 检查点边界，不出失败行
      // （成因与用量由检查点行承接；退避等待 / 被让位 / 止损 / 旧版预约 / 其后夹着别的回合 = 保持失败块）
      if (resumedMaxSteps(events, i)) continue
      const meta = (e.meta ?? {}) as Record<string, unknown>
      const u = meta['usage'] as Record<string, number> | undefined
      // C2（W-1c）：失败细类消费——turnEnd meta.kind 九类中文标签 + 处置动作；abortedAt 取消时机；
      // kind 缺失 = 1.22 旧事件（不带键，回退原文 reason——向后兼容）
      const reason = String(meta['reason'] ?? '?')
      const kindLabel = failureKindLabel(typeof meta['kind'] === 'string' ? (meta['kind'] as string) : null)
      const abortedLabel = ABORTED_AT_LABEL[String(meta['abortedAt'] ?? '')] ?? null
      const isError = reason === 'error'
      const kindSuffix = kindLabel ? ` · 失败细类：${kindLabel}` : typeof meta['kind'] === 'string' ? ` · 失败细类：${String(meta['kind'])}（未知类别——原样呈现）` : ''
      const abortSuffix = abortedLabel ? ` · ${abortedLabel}` : ''
      const usageNote = u ? ` · 用量 in ${fmtTok(u['input'] ?? null)} / out ${fmtTok(u['output'] ?? null)} / 缓存读 ${fmtTok(u['cacheRead'] ?? null)}` : ' · 用量未采集'
      // 0.23.1：回合失败可见面——error 回合出独立块「标签：细类 · 原始成因 · 处置提示」（0.23.0 前只显
      // 「turn 收口：error · 失败细类」，内核 meta.detail/userHint 不上屏——2026-12-06 真实使用反馈
      // 「会话断掉没反应」：失败行被整屏工具结果淹没，且成因不可辨）
      const failure = turnFailureView(meta)
      // 0.24.0（ZS-3）：失败 / 截断回合动作钮数据源——error（含 max-steps）/ max-tokens 收口可【重发为新回合】
      // （同一输入重来，原收口不改写）；【继续】恒给。非 error 行文字逐字节不变（0.23.1 纪律——只加动作区）
      const failedTurn = failedTurnRetryOf(events, e.turnId)
      const failActions: FailActions | undefined = failedTurn ? { retry: failedTurn, causeText: failure.cause } : undefined
      items.push({
        seq: e.seq,
        kind: 'line',
        tone: isError ? 'warn' : 'dim',
        ...(failure.cause !== null ? { turnFailed: true as const } : {}),
        ...(failActions ? { failActions } : {}),
        text: failure.cause !== null
          ? `${failure.label}${kindLabel ? `：${kindLabel}` : ''} · ${failure.cause}${failure.hint ? ` · ${failure.hint}` : ''}${failure.retryable ? '（内核标注：可重试）' : ''}${abortSuffix}${usageNote}`
          : `turn 收口：${reason}${abortSuffix}${kindSuffix}${usageNote}`,
      })
    } else if (e.kind === 'system') {
      const type = String(p['type'] ?? '')
      // S6（D-S6-5 / D-C3 转真值）：记忆注入行——meta.injection==='memory'（宿主装配层落链）
      const meta = (e.meta ?? {}) as Record<string, unknown>
      if (meta['injection'] === 'memory') {
        items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `记忆注入 ${String(meta['count'] ?? '?')} 条（${String(meta['chars'] ?? '?')} 字符——loadMemoryForInjection 确定性拼装）` })
        continue
      }
      // T-MP：个性化指令注入行（实时跟随——设置变更/压缩重注即新事件，行取最新一条）
      if (meta['injection'] === 'persona') {
        const ts = String(meta['toneStyle'] ?? '')
        items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `回复风格已应用${ts && ts !== 'default' ? `：${ts}` : ''}（persona 注入落链 · ${String(meta['chars'] ?? '?')} 字符——实时跟随，设置变更/压缩后追加）` })
        continue
      }
      if (type === 'session-start') items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: '会话已创建（session-start 已落链）' })
      else if (type === 'model/set') items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `模型切换 → ${String(p['model'] ?? '?')}（model/set 已落链）` })
      else if (type === 'session/rename') items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `会话重命名 → ${String(p['title'] ?? '?')}` })
      else if (type === 'session/policy') items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `会话策略 → ${String(p['policy'] ?? '?')}（session/policy 已落链）` })
      // CR-2（R3 检查点行）：CR-1 形态（runId + progress）的 scheduled / finished 叙事 = 检查点行——取代
      // 「自动续跑：… → T12」旧文案；收尾叙事走收尾行、止损叙事走止损行（CR-3），旧链续段叙事（无 runId / progress）走下面的既有文案
      else if (type === 'turn/continuation' && checkpointRowOf(e)) {
        const checkpoint = checkpointRowOf(e)!
        // VB 批：验收确定性跳过的单轮 Run 不出收口行（纯问答每轮补一行「完成」是噪音）
        if (!(checkpoint.outcome === 'finished' && checkpoint.acceptance?.skipped && checkpoint.round <= 1)) {
          items.push({
            seq: e.seq,
            kind: 'line',
            tone: 'ok',
            text: checkpointRowText(checkpoint, checkpoint.outcome === 'scheduled' ? sourceTurnUsage(events, i, checkpoint.sourceTurnId) : null) ?? '',
            checkpoint,
          })
        }
      } else if (type === 'turn/continuation' && wrapupFactOf(e)) {
        // CR-3（§6.8）：收尾行——自动止损之后追加的一轮，只交代不续跑
        const fact = wrapupFactOf(e)!
        items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: wrapupRowText(fact), wrapup: fact })
      } else if (type === 'turn/continuation' && stopFactOf(e)) {
        // CR-3 止损行（R7 / R9）：文案与下面的旧叙事分支同源（continuationLineText）；带链尾判定——
        // 动作条（继续执行 / 调整预算）只挂链尾，其后有新消息 = 用户已接手
        const fact = stopFactOf(e)!
        items.push({
          seq: e.seq,
          kind: 'line',
          tone: 'warn',
          text: continuationLineText(p),
          stop: { ...fact, atTail: stopAtTail(events, i) },
        })
      } else if (type === 'turn/continuation') {
        // 旧链续段叙事（无 runId / progress）与让位叙事：文案与止损行同源
        const legacy = String(p['outcome'] ?? '')
        items.push({ seq: e.seq, kind: 'line', tone: legacy === 'scheduled' ? 'ok' : legacy === 'withdrawn' ? 'dim' : 'warn', text: continuationLineText(p) })
      }
      // VB 批：验收叙事行（契约冻结 / 确定性跳过 / 结论 / 人工收口）与边界 hold 行——只读链上事实，不下结论
      else if (type === 'acceptance/spec') {
        // VB2 批二：第 2 级来源 = 技能随附 GOALS.md（sourceRef = 活跃技能 id，多个逗号分隔 = 并集合并）
        const src =
          p['sourceKind'] === 'workspace' ? '工作区默认 .car/GOALS.md'
            : p['sourceKind'] === 'skill' ? `技能随附 GOALS.md（${String(p['sourceRef'] ?? '?')}）`
              : '会话显式条件'
        items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `验收契约已冻结（${String(p['specId'] ?? '?')} · 来源：${src} · sha256 ${String(p['contentHash'] ?? '').slice(0, 12)}）——本次任务按这份契约验收，中途改契约文件不生效` })
      } else if (type === 'acceptance/skip') {
        items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: '验收：确定性跳过（纯问答——任务内零写入、未声明交付物、契约不要求测试证据；不调模型）' })
      } else if (type === 'acceptance/run') {
        // VB2 批二：影子副本验证（宿主在工作区外的临时副本里重跑契约 verify.commands——输出不进链，日志落 userData 证据目录）
        const run = (p['run'] ?? null) as Record<string, unknown> | null
        const cmds = run && Array.isArray(run['commands']) ? (run['commands'] as Record<string, unknown>[]) : []
        const idsOf = (pick: (c: Record<string, unknown>) => boolean): string => cmds.filter(pick).map((c) => String(c['id'] ?? '')).join('、')
        const superseded = p['superseded'] === true ? `——已被取代（${String(p['supersedeReason'] ?? '')}），留痕不驱动动作` : ''
        const evidence = p['evidenceDir'] ? ` · 证据目录 ${String(p['evidenceDir'])}` : ''
        if (p['phase'] === 'start') {
          const ids = Array.isArray(p['commands']) ? (p['commands'] as Record<string, unknown>[]).map((c) => String(c['id'] ?? '')).join('、') : ''
          items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `影子副本验证：开始（${ids || '?'}）——在工作区外的临时副本里重跑契约验证命令，不改动工作区；命令逐条过命令安全规则${superseded}` })
        } else {
          const outcome = String(p['outcome'] ?? run?.['outcome'] ?? '')
          const okN = cmds.filter((c) => c['outcome'] === 'passed').length
          const note = typeof run?.['note'] === 'string' && run['note'] ? run['note'].slice(0, 200) : ''
          const text =
            outcome === 'passed' ? `${okN} 条通过（副本 ${(run?.['shadow'] as Record<string, unknown> | null)?.['files'] ?? '?'} 个文件；验证前后工作区无改动）`
              : outcome === 'failed' ? `${idsOf((c) => c['outcome'] === 'failed')} 失败——验收器据此判 fail`
                : outcome === 'timed-out' ? `${idsOf((c) => c['outcome'] === 'timed-out')} 超时`
                  : outcome === 'aborted' ? '中止（用户停止 / 会话收口）——命令结果不作证据'
                    : outcome === 'partial' ? `部分执行（未执行：${idsOf((c) => c['outcome'] === 'denied' || c['outcome'] === 'error') || '?'}）——未执行的命令没有独立证据`
                      : outcome === 'copy-failed' ? '副本创建失败——未执行任何命令'
                        : outcome === 'error' ? '未能执行' : outcome
          items.push({ seq: e.seq, kind: 'line', tone: outcome === 'passed' && p['superseded'] !== true ? 'ok' : 'warn', text: `影子副本验证：${text}${note ? `：${note}` : ''}${evidence}${superseded}` })
        }
      } else if (type === 'acceptance/verdict') {
        const outcome = String(p['outcome'] ?? '')
        const label =
          outcome === 'pass' ? '通过'
            : outcome === 'fail' ? '未通过'
              : outcome === 'unverifiable' ? '无法核实（证据不足或环境受限）'
                : outcome === 'unparsed' ? '结论无法解析'
                  : outcome === 'error' ? '验收器未完成'
                    : outcome === 'interrupted' ? '验收在途时中断'
                      : outcome
        const checks = Array.isArray(p['checks']) ? (p['checks'] as unknown[]).length : 0
        const rejected = p['rejectedPassReason'] ? `；模型判通过但被宿主驳回（${String(p['rejectedPassReason'])}）` : ''
        const note = typeof p['summary'] === 'string' && p['summary'] ? p['summary'].slice(0, 200)
          : typeof p['detail'] === 'string' && p['detail'] ? p['detail'].slice(0, 200) : ''
        const superseded = p['superseded'] === true ? `——已被取代（${String(p['supersedeReason'] ?? '')}），留痕不驱动动作` : ''
        items.push({ seq: e.seq, kind: 'line', tone: outcome === 'pass' && !p['superseded'] ? 'ok' : 'warn', text: `独立验收：${label}（${checks} 项核对${rejected}）${note ? `：${note}` : ''}${superseded}` })
      } else if (type === 'acceptance/overridden') {
        items.push({ seq: e.seq, kind: 'line', tone: 'warn', text: `验收：人工按现状收口${p['reason'] ? `（${String(p['reason'])}）` : ''}——原验收结论保留，不改写为通过` })
      } else if (type === 'turn/boundary-hold') {
        const waiting = Array.isArray(p['waitingOn']) ? (p['waitingOn'] as string[]).join('、') : ''
        items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `等待边界解除：${String(p['message'] ?? '')}${waiting ? `（等：${waiting}）` : ''}` })
      } else if (type === 'turn/boundary-release') {
        const why = String(p['reason'] ?? '')
        const label = why === 'cleared' ? '条件已满足，继续'
          : why === 'changed' ? `转为等待 ${String(p['nextCode'] ?? '')}`
            : why === 'superseded' ? '现场已被新回合接管'
              : why === 'timeout' ? '等待超时'
                : why === 'restart' ? '会话重新打开，等待终止'
                  : why
        items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `边界已解除：${label}` })
      }
      // DL 批：补发动作留痕（投递面 / 结果 / 第几次——不含终态文字全文）
      else if (type === 'delivery') {
        items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `已向 ${String(p['surfaceId'] ?? '?')} 补发任务终态（${String(p['outcome'] ?? '?')} · 第 ${String(p['attempts'] ?? '?')} 次${p['note'] ? `：${String(p['note'])}` : ''}）` })
      }
      // T-FV：文件查看器动作留痕（file/preview / file/open——屏面只显文件名，路径值不打印）
      else if (type === 'file/preview') items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `已打开预览 ${baseNameOf(String(p['path'] ?? '?'))}（file/preview 已落链 · 路径值不打印）` })
      else if (type === 'file/open')
        items.push({
          seq: e.seq,
          kind: 'line',
          tone: 'dim',
          text: `已用${String(p['how'] ?? 'system') === 'browser' ? '浏览器' : '系统程序'}打开 ${baseNameOf(String(p['path'] ?? '?'))}（file/open 已落链 · 路径值不打印）`,
        })
      // T-ME：记忆进化叙事行（run/apply/reject/failed——candidates 明细在记忆页复核区，屏面只留痕）
      else if (type === 'memory/evolution') {
        const n = Array.isArray(p['candidates']) ? (p['candidates'] as unknown[]).length : 0
        const u = p['usage'] as Record<string, number> | undefined
        items.push({
          seq: e.seq,
          kind: 'line',
          tone: 'dim',
          text: `记忆进化运行 ${String(p['runId'] ?? '?')} · 候选 ${n} 条（${p['auto'] === true ? '自动' : '手动'} · 压力 ${String((p['pressure'] as Record<string, number> | undefined)?.['pct'] ?? '?')}%${u ? ` · usage in ${u['input']}/out ${u['output']}` : ''}——memory/evolution 落链）`,
        })
      } else if (type === 'memory/evolution-apply') {
        items.push({ seq: e.seq, kind: 'line', tone: 'ok', text: `进化候选 ${String(p['cid'] ?? '?')} 已写入（${String(p['op'] ?? '?')}${p['memoryId'] ? ` → ${String(p['memoryId'])}` : ''}）——memory/evolution-apply 落链` })
      } else if (type === 'memory/evolution-reject') {
        items.push({
          seq: e.seq,
          kind: 'line',
          tone: 'dim',
          text: `进化候选 ${String(p['cid'] ?? '?')} 已放弃（${String(p['op'] ?? '?')}${p['reason'] === 'review-timeout' ? ' · 复核超时默认放弃' : p['feedback'] ? ' · feedback 留痕' : ''}）`,
        })
      } else if (type === 'memory/evolution-failed') {
        items.push({ seq: e.seq, kind: 'line', tone: 'warn', text: `自动进化失败：${String(p['reason'] ?? '?')}` })
      }
      else if (type === 'compact') items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `历史已压缩（context/compact 已落链，seq=${String(e.seq)}）` })
      // K2（1.16 子 Agent）：编排叙事行（复用 system 叙事渲染——零新 IPC）
      // v0.4（T-29）：subagentLink = 子链审计跳转（子链文件 = {sessionsDir}/{subagentId}.jsonl，审计页可开）
      else if (type === 'subagent/spawn') {
        items.push({ seq: e.seq, kind: 'line', tone: 'ok', text: `子 Agent 派生 · ${String(p['subagentId'] ?? '?')}（任务：${String(p['task'] ?? '').slice(0, 60)}——subagent/spawn 已落链）`, subagentLink: String(p['subagentId'] ?? '') || undefined })
      } else if (type === 'subagent/join') {
        // 2026-12-20 长任务实战缺口二：汇合如实两态——叙事带 ok:false（非正常收口 / 零输出）时按 warn 行呈现
        const joinFailed = p['ok'] === false
        items.push({ seq: e.seq, kind: 'line', tone: joinFailed ? 'warn' : 'ok', text: `子 Agent 汇合${joinFailed ? '（未正常收口）' : ''} · ${String(p['subagentId'] ?? '?')}（reason=${String(p['reason'] ?? '?')} · 摘要 ${String(p['summaryChars'] ?? '?')} 字符${p['summaryTruncated'] === true ? ' · 头部已省略' : ''}——全文用 subagent_read 分页读）`, subagentLink: String(p['subagentId'] ?? '') || undefined })
      } else if (type === 'subagent/kill') {
        items.push({ seq: e.seq, kind: 'line', tone: 'warn', text: `子 Agent 终止 · ${String(p['subagentId'] ?? '?')}（subagent/kill 已落链）`, subagentLink: String(p['subagentId'] ?? '') || undefined })
      }
      // 1.24-W2（D-B2-9）：回合结算行——hasUnknownOutcomes 显式 warn = fail-visible（方案 B 终验项）
      else if (type === 'settlement') {
        const row = settlementRow(p as unknown as SettlementLite)
        items.push({ seq: e.seq, kind: 'line', tone: row.tone, text: row.text })
      }
      // 0.25.0（ZS-5）：bash/exit 叙事——退出事实回填到启动该后台任务的工具卡（主面此前亦无此行；任务面板另有行）
      else if (type === 'bash/exit') {
        const list = cardsByTask.get(String(p['taskId'] ?? ''))
        if (list) {
          const fact: BashExitFact = {
            seq: e.seq,
            exitCode: typeof p['exitCode'] === 'number' ? p['exitCode'] : null,
            durationMs: typeof p['durationMs'] === 'number' ? p['durationMs'] : null,
            stopped: p['stopped'] === true,
          }
          for (const c of list) if (!c.bgExit || c.bgExit.seq < fact.seq) c.bgExit = fact
        }
      }
      // C3-B2（D-B2-8）：browser/* 叙事主面分支（B-1 仅审计页可见的缺口补齐；行面零页面内容）
      else if (type === 'context/compact') {
        // CR-5b/c：回合内压缩的宿主叙事——修剪成功 / 检查点摘要（模型生成或退回确定性）/ 跳过或失败（回合照常继续，失败只告警）
        if (p['outcome'] === 'pruned') {
          items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `已精简 ${String(p['count'] ?? '?')} 条超长工具结果（原文留在链上；需要全文时模型可重新调用）` })
        } else if (p['outcome'] === 'checkpoint') {
          // Q-CR9：摘要请求不进主链——它的用量与去向（模型摘要 / 退回原因）在此上屏
          const u = (p['usage'] ?? {}) as Record<string, unknown>
          // K-5（内核 1.30）：本次摘要合并（取代）了几份前序摘要——无键（首次压缩 / 旧内核）不注明
          const merged = mergedSuffix(p['merged'])
          items.push({
            seq: e.seq, kind: 'line', tone: 'dim',
            text: p['source'] === 'model'
              ? `检查点摘要由模型生成（输入 ${String(u['input'] ?? '?')} / 输出 ${String(u['output'] ?? '?')} token）${merged}`
              : `检查点摘要请求未成，已用确定性摘要：${String(p['reason'] ?? '原因未记录')}${merged}`,
          })
        } else {
          items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `回合内压缩未执行：${String(p['reason'] ?? '原因未记录')}（回合照常继续）` })
        }
      }
      else {
        const row = browserRow(type, p)
        if (row) items.push({ seq: e.seq, kind: 'line', tone: row.tone, text: row.text })
      }
    } else if (e.kind === 'compact') {
      // 0.26.0 批 C 终验（C5-3 抓出）：内核「压缩历史」落链事件 kind='compact'（runtime/compact/compaction，
      // 不是 system.type='compact'——旧投影只认后者，压缩后屏面不出叙事行、重开也不见）。
      // 0.26.0 批 D（P1）：升级为可展开分隔条——文案取 payload 计数，摘要端侧展开（不落链）；老链缺字段退化旧文案。
      const fact = compactFactOf(p)
      if (fact === null) {
        items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: `历史已压缩（context/compact 已落链，seq=${String(e.seq)}）` })
      } else {
        items.push({ seq: e.seq, kind: 'line', tone: 'dim', text: compactLineText(fact), compact: fact })
      }
    }
    // kind usage：turnEnd 摘要已覆盖，不重复渲染
  }
  // 0.25.0（ZS-5）：执行中判定 = 无结果且回合 = 运行中回合（运行时快照 / 发送在途乐观值——唯一写权口径不变）。
  // 不以「回合未收口」当执行中：steer 插队的 user 事件带独立 turnId，且已停止 / 中断的回合不该挂着秒表
  for (const card of cards.values()) card.running = card.result === null && card.error === null && card.turnId === runningTurnId
  return { items, routing }
}

/** CR-2（R6）：预算环——四维预算里最紧的一维的占比（满圆 = 100%）；琥珀 = 达到 80%（即将止损） */
const RING_CIRCUMFERENCE = 2 * Math.PI * 7
function RunBudgetRing({ pct, amber }: { pct: number; amber: boolean }) {
  const ratio = Math.min(1, Math.max(0, pct / 100))
  return (
    <svg
      className={`run-ring${amber ? ' amber' : ''}`}
      data-testid="run-budget"
      data-pct={pct}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      role="img"
      aria-label={`预算已用 ${pct}%`}
    >
      <title>{`预算已用 ${pct}%（轮次 / 步数 / 时长 / 请求数四维里最紧的一维${amber ? '——即将触达止损线' : ''}）`}</title>
      <circle className="ring-track" cx="8" cy="8" r="7" />
      <circle
        className="ring-value"
        cx="8"
        cy="8"
        r="7"
        strokeDasharray={RING_CIRCUMFERENCE}
        strokeDashoffset={RING_CIRCUMFERENCE * (1 - ratio)}
      />
    </svg>
  )
}

/** S5（D-S5-4）：★ 默认模型 = localStorage 端侧偏好（不落审计链） */
const DEFAULT_MODEL_KEY = 'car-desktop.defaultModel'
function readDefaultModel(): string | null {
  try { return localStorage.getItem(DEFAULT_MODEL_KEY) } catch { return null }
}
function writeDefaultModel(m: string | null): void {
  try {
    if (m == null) localStorage.removeItem(DEFAULT_MODEL_KEY)
    else localStorage.setItem(DEFAULT_MODEL_KEY, m)
  } catch { /* 存储不可用 = 端侧偏好降级，不阻塞 */ }
}

/** T-MP：显示文件修改过程（渲染显示偏好——fs_write/fs_delete 工具卡显隐；全局键，端侧不落链） */
const SHOW_FS_CARDS_KEY = 'car-desktop.showFsCards'
function readShowFsCards(): boolean {
  try { return localStorage.getItem(SHOW_FS_CARDS_KEY) !== '0' } catch { return true }
}

/** v0.20.0：思考过程显示（渲染显示偏好——实时思考条 + 回合后思考原文折叠块显隐；
 *  OFF = v0.9.0 掩蔽纪律面（计数 chip + 审计跳转）；全局键，端侧不落链） */
const SHOW_THINKING_KEY = 'car-desktop.showThinking'
function readShowThinking(): boolean {
  try { return localStorage.getItem(SHOW_THINKING_KEY) !== '0' } catch { return true }
}

/** v0.20.0：待办面板显示（渲染显示偏好——todo_write 链投影面板显隐；面板隐藏不改链上
 *  事实，审计页恒可查；全局键，端侧不落链） */
const SHOW_TODO_PANEL_KEY = 'car-desktop.showTodoPanel'
function readShowTodoPanel(): boolean {
  try { return localStorage.getItem(SHOW_TODO_PANEL_KEY) !== '0' } catch { return true }
}

/** T-FV-2：状态面板展开策略（auto=手动开合·缺省收起 / always / collapsed——端侧偏好不落审计链；
 *  0.28 起 auto 不再随忙态自动展开——判据见 panel-expand.ts） */
const TASK_PANEL_KEY = 'car-desktop.taskPanel'
type TaskPanelPolicy = 'auto' | 'always' | 'collapsed'
const TASK_PANEL_LABEL: Record<TaskPanelPolicy, string> = { auto: '默认收起', always: '始终展开', collapsed: '始终收起' }
function readTaskPanelPolicy(): TaskPanelPolicy {
  try {
    const v = localStorage.getItem(TASK_PANEL_KEY)
    return v === 'always' || v === 'collapsed' ? v : 'auto'
  } catch { return 'auto' }
}
function writeTaskPanelPolicy(p: TaskPanelPolicy): void {
  try { localStorage.setItem(TASK_PANEL_KEY, p) } catch { /* 存储不可用 = 端侧偏好降级，不阻塞 */ }
}

// K5-F：退役 K5-E 自由模型清单（模型归属端点 URL——设置面板模型列表维护）；挂载时清理遗留键
function clearLegacyCustomModels(): void {
  try { localStorage.removeItem('car-desktop.customModels') } catch { /* 存储不可用 = 无遗留可清 */ }
}

/** v0.3-R1：工作区分组展开态（端侧偏好，不落链）——null = 从未设置（默认全展开） */
const EXPANDED_WS_KEY = 'car-desktop.expandedWs'
function readExpandedWs(): string[] | null {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(EXPANDED_WS_KEY) ?? 'null')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : null
  } catch { return null }
}
function writeExpandedWs(ids: string[]): void {
  try { localStorage.setItem(EXPANDED_WS_KEY, JSON.stringify(ids)) } catch { /* 存储不可用 = 端侧偏好降级，不阻塞 */ }
}

/** v0.20.0：turn 后思考块迁 ChatStream.tsx（0.25.0 批 B——ThinkBlock 按响应轮分段 + 耗时） */

/** 0.25.0（ZS-6）：连续工具段分组摘要（渲染显示偏好——同回合相邻工具卡并成一行摘要；关 = 逐卡展开。
 *  端侧 localStorage 偏好，不落链；全局键） */
const GROUP_TOOL_RUNS_KEY = 'car-desktop.groupToolRuns'
function readGroupToolRuns(): boolean {
  try { return localStorage.getItem(GROUP_TOOL_RUNS_KEY) !== '0' } catch { return true }
}
function writeGroupToolRuns(on: boolean): void {
  try { localStorage.setItem(GROUP_TOOL_RUNS_KEY, on ? '1' : '0') } catch { /* 存储不可用 = 端侧偏好降级，不阻塞 */ }
}

/** 0.29.0 批 D（ZS-13）：会话列表排序偏好（created 按创建 / updated 按最近更新；缺省 created；端侧不落链） */
const SESSION_SORT_KEY = 'car-desktop.sessionSort'
function readSessionSort(): SessionSortMode {
  try { return normalizeSortMode(localStorage.getItem(SESSION_SORT_KEY)) } catch { return 'created' }
}
function writeSessionSort(sort: SessionSortMode): void {
  try { localStorage.setItem(SESSION_SORT_KEY, sort) } catch { /* 存储不可用 = 端侧偏好降级，不阻塞 */ }
}
/** 批 D（ZS-13）：删除撤销窗口（毫秒）——到期撤销条消失，索引 deleted 标志定型（JSONL 仍保留） */
const UNDO_DELETE_MS = 10_000
/** 批 D（ZS-11）：徽标优先级（父行聚合子链徽标时按此序去重排列） */
const BADGE_ORDER: readonly SessionBadge[] = ['authz', 'question', 'faulted', 'running', 'paused', 'unread']
/** 批 D（ZS-11）：徽标释义（title）——数据源口径如实（运行时快照 / 阅读位） */
const BADGE_TITLE: Record<SessionBadge, string> = {
  authz: '待批：有工具调用在等待你的授权（运行时快照 pendingAuthz）',
  question: '待答：模型在等待你的作答（运行时快照 pendingQuestions）',
  faulted: '失败：上一回合故障（连 turnEnd 都未能落链；审计页可查）',
  running: '运行中：有回合正在执行（运行时快照 activeTurnId）',
  paused: '暂停：回合在跑但排队已暂停（【继续队列】解除）',
  unread: '未读：离开后链上有新内容（端侧阅读位 < 链头 seq）',
}

/**
 * 2026-12-21 会话区布局：每个会话显示「最新更新日期」——行内短标签（今天 HH:mm / 昨天 HH:mm / MM-DD HH:mm /
 * 跨年 YYYY-MM-DD）与 hover 完整时刻同源单点（sessionUpdatedAt：链尾事件 ts 优先，空链回退创建时刻）。
 */
function updatedLabelOf(s: Pick<SessionInfo, 'lastEventAt' | 'createdAt'>): { short: string; full: string; fromCreate: boolean } {
  const ts = sessionUpdatedAt(s)
  const ev = s.lastEventAt
  return { short: formatSessionTime(ts), full: formatFullTime(ts), fromCreate: !(typeof ev === 'number' && Number.isFinite(ev) && ev > 0) }
}

/** 会话行 hover 提示：完整标题（省略号截断时可读）+ 最近更新完整时刻 + 会话 id / 事件数（id 移到提示与搜索，行内让位给日期） */
function sessionRowHint(s: SessionInfo): string {
  const { full, fromCreate } = updatedLabelOf(s)
  const lines = [s.title]
  if (full) lines.push(`最近更新：${full}${fromCreate ? '（尚无事件，取创建时刻）' : ''}`)
  lines.push(`会话 ${s.sessionId} · ${s.eventCount} 事件`)
  return lines.join('\n')
}

/** 0.26.0 批 C：端侧偏好存储句柄（隐私模式 / 配额满 = null 或抛——降级不阻塞输入与快捷键） */
function kvStore(): KV | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

export function App() {
  const [probe, setProbe] = useState<HostProbeResult | null>(null)
  const [workspaces, setWorkspaces] = useState<WorkspaceInfo[]>([])
  // v0.3-R1：会话按工作区分桶（侧栏工作区为分组头，展开后各自嵌套展示——跨工作区并行可见）
  const [sessionsByWs, setSessionsByWs] = useState<Record<string, SessionInfo[]>>({})
  // v0.3-R1：工作区分组展开态（端侧偏好持久化——null = 从未设置，默认全展开）
  const [expandedWs, setExpandedWs] = useState<string[] | null>(() => readExpandedWs())
  const [selected, setSelected] = useState<WorkspaceInfo | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  // 0.26.0 批 D（P2）：侧栏草稿徽标索引（端侧派生缓存——真值仍是 localStorage 的 car-desktop.draft::ws::sid 键）
  const [draftKeys, setDraftKeys] = useState<ReadonlySet<string>>(() => {
    try {
      return new Set(Object.keys(window.localStorage).filter((k) => k.startsWith(`${DRAFT_KEY_PREFIX}::`)))
    } catch {
      return new Set()
    }
  })
  const markDraft = useCallback((wsId: string, sid: string, text: string): void => {
    const key = draftKey(wsId, sid)
    const want = text !== ''
    setDraftKeys((prev) => {
      if (prev.has(key) === want) return prev
      const next = new Set(prev)
      if (want) next.add(key)
      else next.delete(key)
      return next
    })
  }, [])
  const [events, setEvents] = useState<SessionEventDTO[]>([])
  const [usage, setUsage] = useState<SessionUsageResult | null>(null)
  const [sessionModel, setSessionModel] = useState<string | null>(null)
  const [meta, setMeta] = useState<Record<string, ModelMetaDTO>>({})
  const [poolMembers, setPoolMembers] = useState<Array<{ id: string; baseUrl: string; model: string; adapterId: string }>>([])
  // K5-D-R2：端点面（models:meta endpoint——模型菜单「自定义端点」组 + 窗口声明随选带入）
  const [endpointMeta, setEndpointMeta] = useState<{ baseUrl: string; adapterId: string; models: Array<{ id: string; contextWindow: number | null }> } | null>(null)
  const [defaultModel, setDefaultModelState] = useState<string | null>(() => readDefaultModel())
  // R-K2-1：授权 pending 改队列（K2 并发子 Agent——多请求并发在途，单槽会顶掉先到的弹窗，
  // 用户只见最新一条、其余静默等超时默认拒；队列化后各弹窗独立倒计时、按 requestId 应答）
  const [pendings, setPendings] = useState<AuthzPendingPush[]>([])
  // v0.20.0 提问窗口卡（ask_user 挂起推送——无限等待；草稿态 = 逐问选择/自由输入/附注）
  const [askCards, setAskCards] = useState<QuestionPendingPush[]>([])
  const [askDrafts, setAskDrafts] = useState<Record<string, AskDraft>>({})
  // 0.12.0（D-V12-3）：同意面结构化——批量勾选集 + 逐卡附注 + 批量共享附注（≤500 字符，内核 1.25.1 落链）
  const [authzSel, setAuthzSel] = useState<Set<string>>(new Set())
  const [authzNotes, setAuthzNotes] = useState<Record<string, string>>({})
  const [authzBatchNote, setAuthzBatchNote] = useState('')
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [update, setUpdate] = useState<UpdateStatusPush | null>(null)
  /** B-2（D-B2-4）：HITL 接管卡（detect 建 / resolved/timeout/aborted 收——受控窗口人工完成语义） */
  const [hitl, setHitl] = useState<BrowserHitlPush | null>(null)
  // 批 C（0.23.0 / S-06）：忙态的唯一写权 = 运行时快照——activeTurnId / activeSince / queue 直读，
  // 渲染层不再从本地布尔量与 user / turnEnd 事件猜测运行态（T1 的 turnEnd 只结束 T1，不写全局
  // 忙态；T1→T2 续跑无假 idle，停止入口不消失）。sendInFlight = 点击到回包之间的在途保持
  // （回包自带权威快照——与推送同走新者胜，故无需任何本地保持态）
  const [runtime, setRuntime] = useState<SessionRuntimeState | null>(null)
  const [sendInFlight, setSendInFlight] = useState(false)
  const active = activeTurnOf(runtime)
  const activeTurnId = active.turnId
  const turnQueue = active.queue
  const turnStartTs = active.since
  const busy = sendInFlight || activeTurnId !== null
  // 0.24.0（ZS-1）：队列横幅三态——暂停（停止 / 回合失败收口后，给【继续队列】入口）/ 续跑提示 / 不显。
  // 暂停态直读快照、不看是否有活动回合：宿主在停止那一刻即推暂停快照（收口前的短暂窗口里队列
  // 确已暂停）——横幅与发送确认条同源，保证「弹了确认 ⟺ 消息会落进暂停队列」无一侧静默。
  // 运行时快照是队列的唯一事实源（批 C S-06）：快照缺席（只读回放会话 / 旧宿主）= 不显横幅。
  const queueBanner: QueueBanner = queueBannerOf(runtime)
  // 0.24.0（ZS-1）：发送前确认——队列处于暂停态时，新消息先问「入队并继续 / 先处置队列」
  // （不静默续跑、不静默清空；值 = 待确认的输入文本——确认期间输入框清空，取消则回填）
  const [queueConfirm, setQueueConfirm] = useState<string | null>(null)
  // 1.19.0：流式增量缓冲（发送后不空等——生成中实时上屏；assistant/turnEnd 事件收口清零）
  const [stream, setStream] = useState<StreamBuf | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  /**
   * CR-3 修「顶部状态条滞后」：turnEnd error 的失败状态条延迟一拍提交（0.23.1 的原意 = 失败行被整屏工具结果淹没时的
   * 可见面）——窗内到达 turn/continuation 叙事即取消；已上屏的在叙事到达时清掉（仅当内容仍是那条失败文案）。
   * text = 失败文案；key = 会话标识（切走后不得补上屏）；timer = 在途延迟（null = 已上屏 / 已取消）。
   */
  const failStatusRef = useRef<{ text: string; key: string; timer: ReturnType<typeof setTimeout> | null } | null>(null)
  const [input, setInput] = useState('')
  // 0.26.0 批 C（ZS-9）：IME 合成标记（ref——击键处理读最新值，不吃闭包旧值）/ 输入历史态 / 拖拽悬停
  const composingRef = useRef(false)
  const historyRef = useRef<HistoryState>(historyInitial())
  const [dragOver, setDragOver] = useState(false)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  /** 输入框最新值（切会话 / 保存草稿时在异步流程里读最新，不吃闭包旧值） */
  const inputRef = useRef('')
  inputRef.current = input
  // ── 0.34.0 P1-7：Composer 升级（原子引用胶囊 / 附件队列 / Queue dock / Enter 投递模式）──
  const [composerRefs, setComposerRefs] = useState<ComposerRef[]>([])
  const composerRefsRef = useRef<ComposerRef[]>([])
  composerRefsRef.current = composerRefs
  const [deliveryMode, setDeliveryModeState] = useState<DeliveryMode>(() => readDeliveryMode(kvStore()))
  const deliveryModeRef = useRef(deliveryMode)
  deliveryModeRef.current = deliveryMode
  const [heldQueue, setHeldQueue] = useState<LocalQueuedItem[]>([])
  const heldQueueRef = useRef<LocalQueuedItem[]>([])
  heldQueueRef.current = heldQueue
  /** 附件登记队列（端侧进度：queued → adding → done/error；并发 2；发送等待队列清空） */
  const [attachQueue, setAttachQueue] = useState<Array<{ id: string; name: string; path: string; status: 'queued' | 'adding' | 'error'; error?: string }>>([])
  const attachSeqRef = useRef(0)
  // 0.34.0 P1-7：附件队列批次汇总（并发 2 完成顺序不定；状态条展示本批累计进度与两态计数）
  const attachBatchRef = useRef({ total: 0, done: 0, fulltext: 0, pathRef: 0 })
  /** @ 文件/目录候选（Host 工作区只读列举；菜单开时按 capSearch 防抖拉取） */
  const [mentionFiles, setMentionFiles] = useState<Array<{ path: string; kind: 'file' | 'dir' }>>([])
  const mentionFilesRef = useRef(mentionFiles)
  mentionFilesRef.current = mentionFiles
  /** 0.34.0 P1-9：Plan 模式 + 右栏计划审阅 + 归档停止确认 + 会话 hover 卡 */
  const [planMode, setPlanModeState] = useState(false)
  const planModeRef = useRef(false)
  planModeRef.current = planMode
  const [planDoc, setPlanDocState] = useState<PlanDoc | null>(null)
  const planDocRef = useRef<PlanDoc | null>(null)
  planDocRef.current = planDoc
  const planArmedRef = useRef<{ wsId: string; sid: string; afterSeq: number } | null>(null)
  const [archiveStop, setArchiveStop] = useState<{ ws: WorkspaceInfo; s: SessionInfo; activeTurnId: string | null; queueCount: number; authzCount: number; askCount: number } | null>(null)
  const setPlanDoc = (doc: PlanDoc | null): void => {
    planDocRef.current = doc
    setPlanDocState(doc)
    const cur = openRef.current
    if (cur) writePlanDoc(kvStore(), cur.wsId, cur.sessionId, doc)
  }
  const setPlanMode = (on: boolean): void => {
    planModeRef.current = on
    setPlanModeState(on)
    const cur = openRef.current
    if (cur) writePlanMode(kvStore(), cur.wsId, cur.sessionId, on)
  }
  // 0.26.0 批 C（ZS-10）：快捷键绑定（端侧 localStorage 偏好；设置页改绑后经 onKeybindingsChanged 重读）
  const [bindings, setBindings] = useState<Record<KeyAction, Combo>>(() => readBindings(kvStore()))
  // 0.26.0 批 C（C3）：会话内查找（全事件域）+ 定位目标（nonce = 每次跳转唯一）
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findIdx, setFindIdx] = useState(0)
  const [focus, setFocus] = useState<{ seq: number; nonce: number } | null>(null)
  // 0.26.0 批 C（C4）：问题地图开关 +（C5）斜杠命令选中位 +（ZS-10）会话切换器
  const [showQMap, setShowQMap] = useState(false)
  const [slashIdx, setSlashIdx] = useState(0)
  const [showSwitcher, setShowSwitcher] = useState(false)
  const [switcherQuery, setSwitcherQuery] = useState('')
  const [manualPath, setManualPath] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [showCtx, setShowCtx] = useState(false)
  // Z-1 延伸（0.15.0 / D-Z15-1）：当前会话 fork-in 分叉点（open 返回 events 零额外请求提取）
  const [openForkPoint, setOpenForkPoint] = useState<ForkPoint | null>(null)
  const [showModelMenu, setShowModelMenu] = useState(false)
  const [modelSearch, setModelSearch] = useState('')
  const [view, setView] = useState<'chat' | 'audit' | 'dash' | 'security' | 'plugins' | 'mcp' | 'settings' | 'memory' | 'caps' | 'persona' | 'repowiki' | 'deploy'>('chat')
  // v0.4（T-29）：子链审计跳转目标——叙事行「查看子链」→ 审计页预选该子链
  const [auditFocus, setAuditFocus] = useState<string | null>(null)
  // ── 0.33.0 会话窗口 P0：右栏统一停靠面（产出 / 变更 / 文件预览 / diff / 谱系 / 子链）+ 会话 View / 折叠偏好 ──
  // 端侧元数据（localStorage，按 ws::sid 隔离，不落链）；旧的 showLineage / viewer / producedOpen / changesOpen 四个
  // 开关改为 dock 的派生态 + 适配函数（外部调用点与既有 testid 保持兼容）
  const [dock, setDock] = useState<DockState>(() => ({ ...EMPTY_DOCK, tabs: [] }))
  const dockRef = useRef<DockState>(dock)
  dockRef.current = dock
  const dockSessionRef = useRef<{ wsId: string; sid: string } | null>(null)
  const [sessionWindow, setSessionWindow] = useState<SessionWindowPrefs>({ ...DEFAULT_SESSION_WINDOW_PREFS })
  const sessionWindowRef = useRef(sessionWindow)
  sessionWindowRef.current = sessionWindow
  // ── 0.34.0 P2-10：外壳响应式状态（视口宽度 / 侧栏宽与折叠 / 右栏偏好宽；端侧 localStorage 全局一份）──
  const [viewportW, setViewportW] = useState(() => (typeof window === 'undefined' ? 1280 : window.innerWidth))
  const [sidebarWidth, setSidebarWidth] = useState(() => readSidebarWidth(kvStore()))
  const sidebarWidthRef = useRef(sidebarWidth)
  sidebarWidthRef.current = sidebarWidth
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => readSidebarCollapsed(kvStore()))
  /** compact 窥视展开 / drawer 抽屉打开（内存态，不持久化） */
  const [sidebarOpen, setSidebarOpen] = useState(false)
  // CW-5：左栏两区折叠态（工作台 / 管理台；端侧 localStorage，坏值回退展开）
  const [navGroupCollapsed, setNavGroupCollapsed] = useState(() => readNavGroupCollapsed(kvStore()))
  const toggleNavGroupCollapsed = (group: NavGroupId): void => {
    setNavGroupCollapsed((prev) => {
      const next = toggleNavGroup(prev, group)
      writeNavGroupCollapsed(kvStore(), next)
      return next
    })
  }
  const [dockPreferredWidth, setDockPreferredWidth] = useState<number | null>(() => readDockWidth(kvStore()))
  const dockPreferredWidthRef = useRef<number | null>(dockPreferredWidth)
  dockPreferredWidthRef.current = dockPreferredWidth
  // ── 0.34.0 P2-11：ui-registry 订阅版本（运行期追加 View / 会话头 action / dock kind 时即时重渲染）──
  const [registryRev, setRegistryRev] = useState(() => uiRegistryVersion())
  const commitDock = (fn: (prev: DockState) => DockState): void => {
    const next = fn(dockRef.current)
    if (next === dockRef.current) return
    dockRef.current = next
    setDock(next)
    const key = dockSessionRef.current
    if (key) writeDock(kvStore(), key.wsId, key.sid, next)
  }
  /** 载入某会话的右栏 dock + 会话窗口偏好（openSessionById 落地；写盘目标同步切换） */
  const loadSessionWindowState = (wsId: string, sid: string): DockState => {
    const loaded = readDock(kvStore(), wsId, sid)
    dockSessionRef.current = { wsId, sid }
    dockRef.current = loaded
    setDock(loaded)
    const prefs = readSessionWindowPrefs(kvStore(), wsId, sid)
    sessionWindowRef.current = prefs
    setSessionWindow(prefs)
    return loaded
  }
  const resetSessionWindowState = (): void => {
    dockSessionRef.current = null
    const empty: DockState = { ...EMPTY_DOCK, tabs: [] }
    dockRef.current = empty
    setDock(empty)
    sessionWindowRef.current = { ...DEFAULT_SESSION_WINDOW_PREFS }
    setSessionWindow({ ...DEFAULT_SESSION_WINDOW_PREFS })
    composerRefsRef.current = []
    setComposerRefs([])
    planModeRef.current = false
    setPlanModeState(false)
    planDocRef.current = null
    setPlanDocState(null)
    heldQueueRef.current = []
    setHeldQueue([])
  }
  const producedOpen = isDockTabShown(dock, 'produced')
  const changesOpen = isDockTabShown(dock, 'changes')
  const showLineage = isDockTabShown(dock, 'lineage')
  const filesOpen = isDockTabShown(dock, 'files')
  const dockVisible = isDockVisible(dock)
  // 0.34.0 P2-10：外壳几何（断点 / 侧栏 rail 或 drawer / 右栏 push 宽度与 400px 中栏保底 / 窄屏自动全屏）
  const shell = useMemo(
    () =>
      computeShellLayout({
        viewportWidth: viewportW,
        sidebarWidth,
        sidebarCollapsed,
        sidebarOpen,
        dockVisible,
        dockPreferredWidth,
        dockFullscreen: dock.fullscreen,
      }),
    [viewportW, sidebarWidth, sidebarCollapsed, sidebarOpen, dockVisible, dockPreferredWidth, dock.fullscreen],
  )
  const shellRef = useRef(shell)
  shellRef.current = shell
  useEffect(() => {
    const onResize = (): void => setViewportW(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  // 离开 drawer 时收起抽屉（compact 窥视展开在模式切换时也复位）
  useEffect(() => {
    if (shell.mode !== 'drawer') setSidebarOpen(false)
  }, [shell.mode])
  // compact：打开右栏时自动收起手动展开的左栏（DSH 口径）
  useEffect(() => {
    if (shell.mode === 'compact' && dockVisible) setSidebarOpen(false)
  }, [shell.mode, dockVisible])
  // drawer：Esc 关闭抽屉
  useEffect(() => {
    if (!(shell.mode === 'drawer' && shell.sidebarDrawerOpen)) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setSidebarOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [shell.mode, shell.sidebarDrawerOpen])
  useEffect(() => subscribeUiRegistry(() => setRegistryRev(uiRegistryVersion())), [])
  const extraViews = useMemo(() => listExtraConversationViews(), [registryRev])
  const headerActions = useMemo(() => listHeaderActions(), [registryRev])
  // 扩展 View 被注销后，已保存的 view 偏好回退到内置「对话」
  useEffect(() => {
    const v = sessionWindow.view
    if (v !== 'chat' && v !== 'trace' && v !== 'files' && v !== 'subchains' && !getConversationView(v)) {
      updateSessionWindow({ view: 'chat' })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [registryRev, sessionWindow.view])
  const toggleDockKind = (mk: () => DockTab, shown: boolean, next?: boolean | ((open: boolean) => boolean)): void => {
    const want = next === undefined ? !shown : typeof next === 'function' ? next(shown) : next
    commitDock((prev) => (want ? openDockTab(prev, mk()) : closeDockTab(prev, mk().id)))
  }
  const setProducedOpen = (next?: boolean | ((open: boolean) => boolean)): void => toggleDockKind(producedTab, producedOpen, next)
  const setChangesOpen = (next?: boolean | ((open: boolean) => boolean)): void => toggleDockKind(changesTab, changesOpen, next)
  const setShowLineage = (next?: boolean | ((open: boolean) => boolean)): void => toggleDockKind(lineageTab, showLineage, next)
  const setFilesOpen = (next?: boolean | ((open: boolean) => boolean)): void => toggleDockKind(filesTab, filesOpen, next)
  /** 当前活动 dock tab（渲染分支与 viewer 派生共用） */
  const activeDockTab = activeDockTabOf(dock)
  // T-FV：文件查看器目标——由活动 dock tab 派生（文件 / diff 统一在右栏 tab 中打开）
  const viewer: ViewerTarget | null =
    selected && openId && dockVisible && activeDockTab?.kind === 'file'
      ? {
          workspaceId: selected.id,
          sessionId: openId,
          path: activeDockTab.path,
          source: activeDockTab.source,
          ...(activeDockTab.changeSeq !== undefined ? { change: { seq: activeDockTab.changeSeq } } : {}),
          ...(activeDockTab.openDiffTab ? { openDiffTab: true } : {}),
        }
      : null
  const setViewer = (next: ViewerTarget | null): void => {
    if (next === null) {
      const cur = activeDockTabOf(dockRef.current)
      if (cur?.kind === 'file') commitDock((prev) => closeDockTab(prev, cur.id))
      return
    }
    commitDock((prev) =>
      openDockTab(
        prev,
        fileTab({
          path: next.path,
          source: next.source,
          ...(next.change ? { changeSeq: next.change.seq } : {}),
          ...(next.openDiffTab ? { openDiffTab: true } : {}),
        }),
      ),
    )
  }
  const updateSessionWindow = (patch: Partial<SessionWindowPrefs>): void => {
    const next = { ...sessionWindowRef.current, ...patch }
    sessionWindowRef.current = next
    setSessionWindow(next)
    const key = dockSessionRef.current
    if (key) writeSessionWindowPrefs(kvStore(), key.wsId, key.sid, next)
  }
  // 0.28：会话产出区（右侧多块展示）——打开的块按绝对路径记（会话内 UI 态，不落链）；切会话清空
  const [producedBlocks, setProducedBlocks] = useState<string[]>([])
  const [producedActive, setProducedActive] = useState<string | null>(null)
  useEffect(() => {
    setProducedBlocks([])
    setProducedActive(null)
  }, [openId])
  // ── 0.29.0 批 D（ZS-11 / ZS-13）：会话列表——搜索 / 排序 / 归档区 / 子链展开 / 删除确认与撤销 ──
  const [sessionQuery, setSessionQuery] = useState('')
  const [sessionSort, setSessionSortState] = useState<SessionSortMode>(() => readSessionSort())
  // 0.34.0 P1-6：归档三态（hide / all / only）+ 三档排序（created / updated / manual）+ 手动序 + 水位线 + 内容命中 + hover 卡
  const [archiveFilter, setArchiveFilterState] = useState<ArchiveFilter>(() => {
    try { return normalizeArchiveFilter(localStorage.getItem(ARCHIVE_FILTER_KEY)) } catch { return 'hide' }
  })
  const setArchiveFilter = useCallback((next: ArchiveFilter): void => {
    setArchiveFilterState(next)
    try { localStorage.setItem(ARCHIVE_FILTER_KEY, next) } catch { /* 端侧偏好降级 */ }
  }, [])
  const [manualOrders, setManualOrders] = useState<Record<string, string[]>>(() => readManualOrders(kvStore()))
  const manualOrdersRef = useRef(manualOrders)
  manualOrdersRef.current = manualOrders
  const [draggingSid, setDraggingSid] = useState<{ wsId: string; sid: string } | null>(null)
  const [waterlineExpanded, setWaterlineExpanded] = useState<Set<string>>(new Set())
  const [hoverSess, setHoverSess] = useState<{ ws: WorkspaceInfo; s: SessionInfo; top: number; left: number } | null>(null)
  const [contentHits, setContentHits] = useState<Record<string, SessionSearchHit[]>>({})
  /** 子链列表展开的父会话 id（`wsId::sid`；null = 全收起） */
  const [childrenOpenKey, setChildrenOpenKey] = useState<string | null>(null)
  /** 删除确认条目标（✕ 先弹确认——事件数 / 级联子链数 / JSONL 保留明示） */
  const [confirmDelete, setConfirmDelete] = useState<{ wsId: string; sessionId: string } | null>(null)
  /** 撤销条（删除后 10 秒可撤销；到期自动消失） */
  const [undoDelete, setUndoDelete] = useState<{ wsId: string; sessionId: string; title: string } | null>(null)
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (undoTimerRef.current) clearTimeout(undoTimerRef.current) }, [])
  const setSessionSort = useCallback((next: SessionSortMode): void => {
    setSessionSortState(next)
    writeSessionSort(next)
  }, [])
  // T-FV-2：任务进程条（展开策略三态 + auto 态手动覆盖 + bash 输出行单开态）
  const [taskPanelPolicy, setTaskPanelPolicy] = useState<TaskPanelPolicy>(() => readTaskPanelPolicy())
  // C7（AD-2）：后台完成自动唤醒开关（宿主 userData store——缺省关 deny-by-default；null = 未加载）
  const [bashWakeup, setBashWakeup] = useState<boolean | null>(null)
  const [taskPanelOpen, setTaskPanelOpen] = useState<boolean | null>(null)
  const [bashOutFor, setBashOutFor] = useState<string | null>(null)
  // T-MP：显示文件修改过程（个性化视图开关——chat 流 fs_write/fs_delete 卡显隐）
  const [showFsCards, setShowFsCards] = useState<boolean>(() => readShowFsCards())
  // v0.20.0：思考过程显示 + 待办面板显示（个性化视图开关——chat 主面展示态；端侧偏好不落链）
  const [showThinking, setShowThinking] = useState<boolean>(() => readShowThinking())
  const [showTodoPanel, setShowTodoPanel] = useState<boolean>(() => readShowTodoPanel())
  // 0.28（2026-12-20 用户令「待办和状态默认缩起」）：待办面板缺省收起——面板头常驻（完成数 / 进行中可见），
  // 点开才占消息区；用户展开后保持其选择（会话内 UI 态）
  const [todoOpen, setTodoOpen] = useState(false)
  // 0.25.0（ZS-6）：连续工具段分组摘要总开关（个性化页；端侧偏好不落链）
  const [groupTools, setGroupToolsState] = useState<boolean>(() => readGroupToolRuns())
  const setGroupTools = useCallback((on: boolean): void => {
    setGroupToolsState(on)
    writeGroupToolRuns(on)
  }, [])
  // 0.25.0（ZS-8）：窗口化保留回合数（「显示更早」向上补页；换会话复位）
  const [windowTurns, setWindowTurns] = useState(CHAT_WINDOW_TURNS)
  const [bashOutData, setBashOutData] = useState<BashOutputResultDTO | null>(null)
  // T-24：能力库数据面（引用菜单 / chips / ctx 行）
  const [caps, setCaps] = useState<CapabilityEntryDTO[]>([])
  const [showCapMenu, setShowCapMenu] = useState(false)
  const [capSearch, setCapSearch] = useState('')
  // RW-2：@菜单 wiki 页面段数据源（当前工作区 manifest——repoWikiGet 现成通道；菜单开时懒加载）
  const [wikiPages, setWikiPages] = useState<RepoWikiPageDTO[]>([])
  // @提及引用：菜单由输入尾 @query 触发时置位——关闭/选中即剥离触发串（@ 非消息内容）
  const [mentionArmed, setMentionArmed] = useState(false)
  const [policy, setPolicy] = useState<SessionPolicyDTO>('default')
  const [showPolicy, setShowPolicy] = useState(false)
  // CW-2：执行上下文条规则计数——读自既有 fileSecurity:get / commandSecurity:get（任一失败 = null → fail-visible）
  const [fileSec, setFileSec] = useState<FileSecurityState | null>(null)
  const [cmdSec, setCmdSec] = useState<CommandSecurityState | null>(null)
  const refreshSecurity = useCallback(async () => {
    try { setFileSec(await window.car.fileSecurityGet()) } catch { setFileSec(null) }
    try { setCmdSec(await window.car.commandSecurityGet()) } catch { setCmdSec(null) }
  }, [])
  useEffect(() => { void refreshSecurity() }, [refreshSecurity])
  // 回到对话视图即刷新（安全中心保存规则后切回 → 计数更新）；窗口 focus 同刷
  useEffect(() => { if (view === 'chat') void refreshSecurity() }, [view, refreshSecurity])
  useEffect(() => {
    const onFocus = (): void => void refreshSecurity()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshSecurity])
  const securitySummary = summarizeWorkbenchSecurity(fileSec, cmdSec)
  const [windowSel, setWindowSel] = useState<number | null>(null) // S4-S3 受控版：null = 跟随元数据/端点
  const [contextWindow, setContextWindow] = useState<number | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const openRef = useRef<{ wsId: string; sessionId: string } | null>(null)
  // 0.25.0（ZS-8）：贴底跟随状态机——ref 为判定真值（滚动事件 / 布局副作用里读最新值，不吃闭包旧值），
  // state 供渲染。贴底 = 新内容自动跟随；上翻即脱钉，锚点 = 脱钉时的链头 seq（其后的行 = 新内容）
  const followRef = useRef<FollowState>(followInitialState())
  const [follow, setFollowState] = useState<FollowState>(() => followInitialState())
  const setFollow = useCallback((next: FollowState): void => {
    followRef.current = next
    setFollowState(next)
  }, [])
  // 会话级阅读位（ws::sid → 离开时读到的链 seq；贴底 = 链头）。进程内保持——持久化是批 D 的接缝
  const readPosRef = useRef<Map<string, number | null>>(new Map())
  // 0.29.0 批 D（ZS-13）：阅读位持久——启动即从 localStorage 装载（key = seenKey(ws::sid)），离开会话 /
  // 贴底读到链头时写回；未读徽标 = isUnread(seen, headSeq)。会话删除随会话作废键
  useEffect(() => {
    const store = kvStore() as KVEnumerable | null
    // 存储键 = seenKey(`car-desktop.seen::ws::sid`)；内存 Map 键 = `ws::sid`（openSessionById 的 cacheKey 口径）
    const strip = (SEEN_KEY_PREFIX + '::').length
    for (const [k, v] of loadSeen(store)) readPosRef.current.set(k.slice(strip), v)
  }, [])
  // 0.29.0 批 D（ZS-11）：全会话运行时映射（`ws::sid` → 宿主快照）——侧栏徽标 / 组头聚合 / 通知裁决
  // 的数据源；宿主对每个活句柄都推快照（后台会话在跑也会推），此前渲染层只收当前会话的那份。
  // 代次规则：快照 hostEpoch < 已见代次丢弃（旧代次残留）；hostEpoch 变更时整表清空（宿主重启 = 全部作废）
  const runtimeMapRef = useRef<Map<string, SessionRuntimeState>>(new Map())
  const [runtimeMap, setRuntimeMapState] = useState<Map<string, SessionRuntimeState>>(() => new Map())
  const setRuntimeMap = useCallback((next: Map<string, SessionRuntimeState>): void => {
    runtimeMapRef.current = next
    setRuntimeMapState(next)
  }, [])
  const runtimeKeyOf = (workspaceId: string, sessionId: string): string => workspaceId + '::' + sessionId
  // 0.29.0 批 D（ZS-12）：系统通知裁决内存（去重 / 限频）+ 开关（端侧偏好缺省开）
  const notifyMemRef = useRef<NotifyMemory>(createNotifyMemory())
  const [notifyEnabled, setNotifyEnabledState] = useState<boolean>(() => readNotifyEnabled(kvStore()))
  const notifyEnabledRef = useRef(notifyEnabled)
  notifyEnabledRef.current = notifyEnabled
  const sessionsByWsRef = useRef(sessionsByWs)
  sessionsByWsRef.current = sessionsByWs
  const workspacesRef = useRef(workspaces)
  workspacesRef.current = workspaces
  // 0.29.0 批 D（ZS-14）：子链只读对话视图（打开 = session:open 回放快照）
  // 0.32.0 翻案⑧（S2）：视图升级为实时跟随——子链事件 / 增量推送经 chain-live 归并器并入（零新 IPC：
  // 宿主 0.19.0 起就以子链 id 推送两类消息，此前渲染层按「非当前会话」丢弃）。推送处理器是一次挂载的
  // 闭包——目标与节流器经 ref 读写，避免闭包身份变化重挂订阅
  const [chainView, setChainView] = useState<ChainViewState | null>(null)
  const chainViewNonceRef = useRef(0)
  const chainViewRef = useRef<ChainViewState | null>(null)
  chainViewRef.current = chainView
  /** 子链增量节流器的「清在途」入口（订阅 effect 内建；打开 / 关闭视图时调用） */
  const chainStreamResetRef = useRef<() => void>(() => {})
  /** 缺口补拉轮次（每个视图从 0 起；超限 = error fail-visible） */
  const chainAlignRef = useRef(0)
  // 0.32.0 翻案⑧（S3）：当前会话各子代理的尾部输出（键 = ws::子链 id；只留计数 + 末条文本——内存 O(活跃子代理数)）
  const subagentTailsRef = useRef<Map<string, SubagentTail>>(new Map())
  /** 父会话 id → 其子链 id 集（由父链 subagent/spawn 推送登记；子链事件据此归入当前会话的尾部行） */
  const childParentRef = useRef<Map<string, string>>(new Map())
  const [tailsTick, setTailsTick] = useState(0)
  const noteChildEvent = (workspaceId: string, childId: string, events: readonly SessionEventDTO[]): void => {
    const ck = runtimeKeyOf(workspaceId, childId)
    const parent = childParentRef.current.get(ck)
    if (parent === undefined) return
    const cur = openRef.current
    if (!cur || cur.sessionId !== parent) {
      // 切走父会话即丢弃（不为别的会话留缓存）
      childParentRef.current.delete(ck)
      subagentTailsRef.current.delete(ck)
      return
    }
    subagentTailsRef.current.set(ck, reduceSubagentTail(subagentTailsRef.current.get(ck), events))
    setTailsTick((t) => t + 1)
  }
  // 恢复到未读位时分隔线滚到视口上沿（首帧绘制前——不闪链头）
  const scrollToDividerRef = useRef(false)
  const prevHeightRef = useRef(0)
  const prevWindowStartRef = useRef(0)
  // 0.25.0（ZS-4）：流式增量节流器（订阅 effect 内建——换会话 / 收口时经 clearStream 清缓冲）
  const deltaThrottleRef = useRef<DeltaThrottle | null>(null)
  const clearStream = useCallback((): void => {
    if (deltaThrottleRef.current) deltaThrottleRef.current.reset()
    else setStream(null)
  }, [])
  // 批 D（S-07）：会话投影存储——所有合并按 seq 去重保序、hash 冲突即报错（取代 C8 的裸数组缓存：
  // 此前推送处理器直接 append、响应用 await 前的旧引用覆盖）。key = ws::sid → 该会话的事件投影
  const projectionRef = useRef<ProjectionStore | null>(null)
  const projection = (): ProjectionStore => {
    if (!projectionRef.current) projectionRef.current = createProjectionStore()
    return projectionRef.current
  }
  // 批 D（S-07）：打开票据 / 删除墓碑统一由无 React 依赖的生命周期模块承载（可行为测试）。
  const openLifecycleRef = useRef<OpenLifecycle | null>(null)
  const openLifecycle = (): OpenLifecycle => {
    if (!openLifecycleRef.current) openLifecycleRef.current = createOpenLifecycle()
    return openLifecycleRef.current
  }
  // 1.27.4/0.23.0（S-10）：恢复报告的未执行输入（重发为新回合的数据源——显式触发，不自动重跑）
  const [retryableTurns, setRetryableTurns] = useState<NotExecutedTurn[]>([])
  // T-33（v0.3 终验 D2）：恢复横幅已显会话集（进程内幂等——重开不复显）
  const recoveryShownRef = useRef<Set<string>>(new Set())
  // 批 B（0.23.0 / S-03）：已应用的运行时快照版本（按会话 key——切换会话互不串）+ 打开在途日志
  const runtimeAppliedRef = useRef<{ key: string; version: RuntimeVersion } | null>(null)
  const runtimeFlightRef = useRef<{ key: string; log: RuntimeFlightEntry[] } | null>(null)
  // 批 B（S-04）：宿主进程状态（null = 未收到任何状态广播——视为就绪）；所见最新代次（旧代次状态丢弃）
  const [hostStatus, setHostStatus] = useState<HostStatusPush | null>(null)
  const hostEpochSeenRef = useRef(0)

  // 0.26.0 批 C 终验（C5-1 现场）：Electron IPC 包装前缀是噪声、且把 CAR-E-* 错误码挤到后面——
  // 剥掉 `Error invoking remote method '<channel>': Error: ` 一层，保留内核错误码与原文（fail-visible 不弱化）
  const fail = useCallback((e: unknown) => {
    const raw = e instanceof Error ? e.message : String(e)
    setError(raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''))
  }, [])

  // ── 0.26.0 批 C（ZS-9）：每会话草稿（端侧元数据，按 ws::sid 隔离，不落链） ──
  /** 草稿随输入落 localStorage（空串 = 清除——发送成功后不留残稿）；换会话时的保存 / 恢复在 openSessionById */
  useEffect(() => {
    if (!selected || !openId) return
    writeDraft(kvStore(), draftKey(selected.id, openId), input)
    markDraft(selected.id, openId, input)
  }, [input, openId, selected?.id, markDraft])
  // 0.34.0 P1-7：原子引用胶囊按会话持久化（端侧元数据，不落链）
  useEffect(() => {
    if (!selected || !openId) return
    writeComposerRefs(kvStore(), selected.id, openId, composerRefs)
  }, [composerRefs, openId, selected?.id])
  // 0.34.0 P1-6：会话内容搜索（Host 防抖 250ms——标题/id 命中之外的内容命中补充）
  useEffect(() => {
    const q = sessionQuery.trim()
    if (!q || workspaces.length === 0) {
      setContentHits({})
      return
    }
    let alive = true
    const timer = setTimeout(() => {
      void Promise.all(
        workspaces.map(async (w): Promise<[string, SessionSearchHit[]]> => {
          try {
            const r: SessionSearchResult = await window.car.searchSessionContent(w.id, q)
            return [w.id, r.hits]
          } catch {
            return [w.id, []]
          }
        }),
      ).then((entries) => {
        if (!alive) return
        const next: Record<string, SessionSearchHit[]> = {}
        for (const [wsId, hits] of entries) {
          if (hits.length > 0) next[wsId] = hits
        }
        setContentHits(next)
      })
    }, 250)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [sessionQuery, workspaces])
  // 0.34.0 P1-7：@ 文件/目录候选（菜单开时按 capSearch 防抖只读列举工作区）
  useEffect(() => {
    if (!showCapMenu || !mentionArmed || !selected) {
      setMentionFiles([])
      return
    }
    let alive = true
    const timer = setTimeout(() => {
      void window.car
        .listWorkspaceFiles(selected.id, capSearch)
        .then((r) => {
          if (alive) setMentionFiles(r.entries)
        })
        .catch(() => {
          if (alive) setMentionFiles([])
        })
    }, 120)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [showCapMenu, mentionArmed, capSearch, selected?.id])
  /** 批 D（ZS-13）：当前会话贴底时读到链头即记阅读位（内存 + localStorage）——未读徽标、重启后的阅读位
   *  与「离开时记位」同源同值（否则关掉应用时正在看的会话下次会被误标未读） */
  useEffect(() => {
    if (!selected || !openId || !follow.pinned) return
    const cacheKey = selected.id + '::' + openId
    const head = projection().get(cacheKey)?.at(-1)?.seq ?? null
    if (head === null) return
    if (readPosRef.current.get(cacheKey) === head) return
    readPosRef.current.set(cacheKey, head)
    writeSeen(kvStore(), seenKey(selected.id, openId), head)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 投影以函数取最新（ref 语义），不进依赖
  }, [events, follow.pinned, openId, selected?.id])
  /** 多行自动增高（上限约 8 行，超出转滚动——输入区不吃掉消息流）；未到封顶时关滚动条
      （border-box 下 height 按 line-height 计，比含 padding 的 scrollHeight 恒差 2px——不关会永远露滚动条） */
  useLayoutEffect(() => {
    const el = composerRef.current
    if (!el) return
    const lh = Number.parseFloat(window.getComputedStyle(el).lineHeight) || 20
    el.style.height = 'auto'
    const h = inputHeight(el.scrollHeight, lh)
    el.style.height = `${h}px`
    el.style.overflowY = el.scrollHeight > h ? 'auto' : 'hidden'
  }, [input, openId])
  /** 程序化改输入（改问法带入原文 / 回填）——退历史态并卸掉 @ 触发态 */
  const setComposerText = (v: string): void => {
    historyRef.current = historyInitial()
    setInput(v)
    if (mentionArmed) {
      setMentionArmed(false)
      setShowCapMenu(false)
      setCapSearch('')
    }
  }

  /**
   * 批 C（S-06）：应用一份运行时快照——(hostEpoch, rev) 新者胜（旧代次 / 旧修订丢弃）；
   * push:session-runtime 与 turn:send 回包两路共用（两路不保证到达序）。当前会话过滤由调用方负责。
   */
  const applyRuntime = useCallback((r: SessionRuntimeState): void => {
    if (r.hostEpoch < hostEpochSeenRef.current) return // 旧代次快照
    const ck = r.workspaceId + '::' + r.sessionId
    const applied = runtimeAppliedRef.current
    if (applied && applied.key === ck && !runtimeIsNewer(applied.version, r)) return
    runtimeAppliedRef.current = { key: ck, version: { hostEpoch: r.hostEpoch, rev: r.rev } }
    setPendings(r.pendingAuthz)
    setAskCards(r.pendingQuestions)
    setRuntime(r)
  }, [])

  /**
   * 0.29.0 批 D（ZS-12）：系统通知裁决 + 发出。只认三类（等待授权 / 等待作答 / 回合失败）；裁决纯函数
   * （窗口失焦或非当前会话才发、同卡去重、同类限频、全局限频）；文案不打印路径 / 命令内容。
   */
  const maybeNotify = useCallback((kind: NotifyKind, workspaceId: string, sessionId: string, cardKey: string, detail: { tool?: string; questions?: number; code?: string }): void => {
    const cur = openRef.current
    const isCurrent = !!cur && cur.wsId === workspaceId && cur.sessionId === sessionId
    const ok = shouldNotify(notifyMemRef.current, {
      kind,
      sessionKey: runtimeKeyOf(workspaceId, sessionId),
      cardKey,
      now: Date.now(),
      windowFocused: typeof document !== 'undefined' && document.hasFocus(),
      isCurrent,
    }, notifyEnabledRef.current)
    if (!ok) return
    const title = (sessionsByWsRef.current[workspaceId] ?? []).find((s) => s.sessionId === sessionId)?.title ?? '未命名会话'
    void window.car
      .notifyShow({ ...notifyTextOf(kind, title, detail), workspaceId, sessionId })
      .then((r) => { if (!r.ok) setStatus(`系统通知未发出：${r.error ?? '未知原因'}`) })
      .catch(() => { /* 通知是提醒面非功能面——失败不阻塞 */ })
  }, [])

  const setDefaultModel = useCallback((m: string | null) => {
    setDefaultModelState(m)
    writeDefaultModel(m)
  }, [])

  const refreshSessions = useCallback(
    async (wsId: string) => {
      const list = await window.car.listSessions(wsId)
      setSessionsByWs((prev) => ({ ...prev, [wsId]: list }))
    },
    [],
  )

  // T-24：能力库数据面刷新（视图 CRUD / 引用菜单共用）
  const refreshCaps = useCallback(
    async (wsId: string) => {
      try {
        setCaps((await window.car.capabilityList(wsId)).entries)
      } catch {
        setCaps([]) // 无工作区/载入失败 = 空清单（视图内 onFail 已可见，菜单面不阻塞）
      }
    },
    [],
  )
  // RW-2：@菜单 wiki 页面段懒加载（菜单开/工作区切换时拉 manifest——wiki 未生成 = 空清单不阻塞菜单）
  useEffect(() => {
    if (!showCapMenu || !selected) return
    let cancelled = false
    void window.car
      .repoWikiGet(selected.id)
      .then((m) => {
        if (!cancelled) setWikiPages(m?.pages ?? [])
      })
      .catch(() => {
        if (!cancelled) setWikiPages([])
      })
    return () => {
      cancelled = true
    }
  }, [showCapMenu, selected])
  // 视图 CRUD 后刷新数据面（稳定引用——防 CapabilityView 副作用因闭包身份变化而循环重载）
  const capsChanged = useCallback(() => {
    if (selected) void refreshCaps(selected.id)
  }, [selected, refreshCaps])
  // ── 初始化 + 推送订阅（一次挂载，按 openRef 过滤当前会话） ──────────────
  useEffect(() => {
    // 0.25.0（ZS-4）：流式增量按 50ms 窗合并（尾沿节流）——归并语义不变（applyStreamDelta 在节流器内），
    // 只是不再逐增量重渲。冲刷前复核会话：换会话后迟到的冲刷不得把上一会话的残字落到新会话
    let deltaKey = ''
    const throttle = createDeltaThrottle({
      windowMs: 50,
      apply: (buf) => {
        const cur = openRef.current
        setStream(buf !== null && cur !== null && deltaKey === cur.wsId + '::' + cur.sessionId ? buf : null)
      },
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (h) => window.clearTimeout(h as number),
    })
    deltaThrottleRef.current = throttle
    // 0.32.0 翻案⑧（S2）：子链实时视图增量队列（50ms 窗合并，同主面节流口径）——事实本体落链即清在途
    let chainQueue: SessionDeltaPush[] = []
    let chainTimer: number | null = null
    const chainReset = (): void => {
      chainQueue = []
      if (chainTimer !== null) {
        window.clearTimeout(chainTimer)
        chainTimer = null
      }
    }
    const flushChain = (): void => {
      chainTimer = null
      const q = chainQueue
      chainQueue = []
      if (q.length === 0) return
      setChainView((prev) => {
        if (!prev) return prev
        let s = prev
        for (const d of q) s = applyChainDelta(s, d) // 仅实时 / 暂停态并入；其它态原样返回
        return s
      })
    }
    chainStreamResetRef.current = chainReset
    window.car
      .probe()
      .then(setProbe)
      .catch(fail)
    // 启动加载已注册工作区（userData/workspaces.json——重启后侧栏不再为空）
    // v0.3-R1：首次（无端侧偏好）默认全展开；按工作区并行预载会话清单（展开即可见，N 个工作区量小）
    window.car
      .listWorkspaces()
      .then(async (ws) => {
        setWorkspaces(ws)
        // 首次（无端侧偏好）且已有工作区时默认全展开——空清单不写偏好（避免把「加载空窗期」的 [] 污染成用户显式全收缩）
        if (ws.length > 0 && readExpandedWs() == null) {
          setExpandedWs(ws.map((w) => w.id))
          writeExpandedWs(ws.map((w) => w.id))
        }
        const entries = await Promise.all(
          ws.map(async (w) => [w.id, await window.car.listSessions(w.id).catch(() => [] as SessionInfo[])] as const),
        )
        setSessionsByWs(Object.fromEntries(entries))
      })
      .catch(fail)
    // K5-F：清理 K5-E 遗留自由模型清单键（模型已归属端点——设置面板维护）
    clearLegacyCustomModels()
    // S5（D-S5-4）：模型菜单数据面（内置元数据表——池端点随工作区选择刷新）
    window.car
      .modelsMeta()
      .then((r) => { setMeta(r.meta); setPoolMembers(r.pool); setEndpointMeta(r.endpoint) })
      .catch(() => setMeta({}))
    // C7（AD-2）：接回开关初始态（宿主 store——缺省关 deny-by-default）
    window.car
      .bashWakeupGet()
      .then((s) => setBashWakeup(s.autoWakeup))
      .catch(() => setBashWakeup(false))
    const offEvent = window.car.onSessionEvent((p: SessionEventPush) => {
      const cur = openRef.current
      const isCurrent = !!cur && p.workspaceId === cur.wsId && p.sessionId === cur.sessionId
      const ck = p.workspaceId + '::' + p.sessionId
      if (openLifecycle().isDeleted(ck)) return // 已删会话的残留推送不得重建投影
      // 批 D（ZS-12）：后台会话回合失败 → 系统通知（裁决在 maybeNotify：失焦 / 非当前才发、去重限频）；
      // 后台回合正常收口不发通知——只打未读徽标（快照 → idle 迁移时刷新清单，headSeq 推进）
      if (!isCurrent && p.event.kind === 'turnEnd' && !p.event.turnId.startsWith('authz:')) {
        const meta = (p.event.meta ?? {}) as Record<string, unknown>
        if (String(meta['reason'] ?? '') === 'error') {
          const cause = turnFailureView(meta).cause
          maybeNotify('fail', p.workspaceId, p.sessionId, p.event.turnId, { code: cause !== null ? cause.slice(0, 120) : undefined })
        }
      }
      // 批 D（S-07）：现场推送 = 往该会话的投影里合并（seq 去重保序、hash 冲突 fail-visible）——
      // 当前会话 / 打开在途目标 / 已有缓存的非当前会话（切回去时再对齐宿主 head）都并；
      // 无缓存的非当前会话丢弃（既有口径）。当前视图直接取投影（不再 prev + append）
      // 0.32.0 翻案⑧（S2/S3）：子链推送另有去处——实时视图目标 / 当前会话的子代理尾部行。必须先于
      // 「非当前会话无缓存即丢弃」：子链不是当前会话、也没有主面投影缓存，此前这两路数据被整体丢掉
      const live = chainViewRef.current
      if (live && p.workspaceId === live.workspaceId && p.sessionId === live.childId) {
        setChainView((prev) => {
          if (!prev || prev.childId !== p.sessionId) return prev
          try {
            return applyChainEvent(prev, p.event)
          } catch (err) {
            return markChainError(prev, err) // 投影冲突（同 seq 不同 hash）：fail-visible，不静默择一
          }
        })
        // 事实本体到达 = 在途增量收口（与主面同纪律：屏幕无第二事实源——applyChainEvent 已按事件类别清缓冲，
        // 这里负责把尚未冲刷的队列作废，迟到增量不得在全文到达后再上屏）
        chainReset()
      }
      if (p.event.kind === 'system') {
        const sp = p.event.payload as Record<string, unknown> | null
        if (sp?.['type'] === 'subagent/spawn' && typeof sp['subagentId'] === 'string') {
          childParentRef.current.set(runtimeKeyOf(p.workspaceId, String(sp['subagentId'])), p.sessionId)
        }
      }
      noteChildEvent(p.workspaceId, p.sessionId, [p.event])
      const store = projection()
      if (!isCurrent && runtimeFlightRef.current?.key !== ck && !store.has(ck)) return
      try {
        const merged = store.merge(ck, [p.event])
        if (isCurrent) setEvents(merged)
      } catch (err) {
        fail(err) // 投影冲突（同 seq 不同 hash）：fail-visible，不静默择一
        return
      }
      if (!isCurrent || !cur) return
      if (p.event.kind === 'assistant') {
        // 1.19.0：全文事件到达 = 流式缓冲收口（增量之和 ≡ 落链全文，屏幕无第二事实源）
        setStream((s) => (s && s.turnId === p.event.turnId ? null : s))
        throttle.reset() // 0.25.0：在途未冲刷的增量一并作废（事实本体到达，不等尾沿）
      }
      if (p.event.kind === 'thinking') {
        // 0.25.0（ZS-7e 终验修复）：思考块落链 = 该段原文由落链块接管——实时条缓冲清零。既有口径只在
        // assistant / turnEnd 清缓冲：分段后某轮的块一落链，实时条仍挂同段原文（重复上屏），且跨响应轮
        // 累加成「第一轮 + 第二轮」；在途未冲刷的增量同属该块，一并作废
        throttle.settle(p.event.turnId, 'thinking')
      }
      if (p.event.kind === 'toolCall') {
        // 0.25.0（ZS-7e 终验修复）：调用落链 = 本响应轮收口（参数已在工具卡上）——「正在调用工具…（参数流式
        // 生成中）」不再挂到回合结束；执行 / 等待授权的生命周期由工具卡承担
        throttle.settle(p.event.turnId, 'toolCall')
      }
      if (p.event.kind === 'system') {
        // T-ME：进化运行到达 → 状态条提示（候选明细在记忆页复核区——auto 运行用户可能不在记忆页）
        const ep = p.event.payload as Record<string, unknown> | null
        if (ep?.['type'] === 'memory/evolution') {
          const n = Array.isArray(ep['candidates']) ? (ep['candidates'] as unknown[]).length : 0
          setStatus(`记忆进化 ${String(ep['runId'] ?? '')}：候选 ${n} 条待复核（记忆页）`)
        }
        if (ep?.['type'] === 'turn/continuation') {
          // CR-3 修（顶部状态条滞后）：驱动器叙事一到 = 这个 error 收口有承接或已收口（scheduled / wrapup / finished / stopped / withdrawn）——取消未提交的失败状态条、清掉仍在屏的那一条（仅当内容仍是失败文案，不碰别的提示）
          const pending = failStatusRef.current
          if (pending) {
            if (pending.timer !== null) clearTimeout(pending.timer)
            failStatusRef.current = null
            setStatus((s) => (s === pending.text ? null : s))
          }
        }
      }
      if (p.event.kind === 'turnEnd' && !p.event.turnId.startsWith('authz:')) {
        // 1.19.0：turn 收口（含 aborted/error）清残留增量——中断态不留下半截临时文本
        setStream((s) => (s && s.turnId === p.event.turnId ? null : s))
        throttle.reset() // 0.25.0：在途未冲刷的增量一并作废（同上——收口不等尾沿）
        // 批 C（S-06）：turnEnd 不再写全局忙态——T1 收口只结束 T1；宿主可能已接续 T2 而没有
        // 任何「turnStarted」推送。忙态唯一写权 = 运行时快照（activeTurnId）
        // v0.20.0：提问卡随 turn 收口全清（无限等待的收口面——宿主侧 waiter 已按 unanswered
        // 收口，禁留死卡；toolResult「未答」形态落链可查）
        setAskCards((prev) => {
          if (prev.length > 0) setStatus('提问未答已随回合收口（停止/中断——审计页可查问题本体）')
          return []
        })
        // 0.23.1：回合失败上状态条——失败行排在整屏工具结果之后易被淹没，底部状态条是用户视线所在。
        // CR-3 修（顶部状态条滞后）：延迟 FAILURE_STATUS_DELAY_MS 提交——紧随同源续段叙事的 error 收口（检查点边界 /
        // 收尾 / 止损收口）不挂失败提示（窗口内叙事一到即取消，见上面 system 分支）；没被承接的失败照 0.23.1 上屏
        {
          const text = failureStatusLine((p.event.meta ?? {}) as Record<string, unknown>)
          if (text !== null) {
            const pending = failStatusRef.current
            if (pending && pending.timer !== null) clearTimeout(pending.timer)
            const key = openRef.current ? openRef.current.wsId + '::' + openRef.current.sessionId : ''
            const entry: NonNullable<typeof failStatusRef.current> = {
              text,
              key,
              timer: setTimeout(() => {
                if (failStatusRef.current !== entry) return
                failStatusRef.current = null
                const cur2 = openRef.current
                if (!cur2 || cur2.wsId + '::' + cur2.sessionId !== key) return
                setStatus(text)
              }, FAILURE_STATUS_DELAY_MS),
            }
            failStatusRef.current = entry
          }
        }
        void window.car.sessionUsage(cur.wsId, cur.sessionId).then(setUsage).catch(fail)
        // T-33（v0.3 终验 D2）：turn 收口即刷会话列表——eventCount 不再 stale
        void window.car
          .listSessions(cur.wsId)
          .then((list) => setSessionsByWs((prev) => ({ ...prev, [cur.wsId]: list })))
          .catch(() => {})
      }
    })
    // 1.19.0：流式增量订阅（渲染提示面——按当前打开会话过滤；子链增量随 sessionId 过滤自然丢弃）
    // 0.32.0 翻案⑧（S2）：子链增量不再丢弃——实时视图目标是该子链时经节流器并入（50ms 窗合并，同主面）
    const offDelta = window.car.onSessionDelta((p: SessionDeltaPush) => {
      const cur = openRef.current
      const live = chainViewRef.current
      if (live && p.workspaceId === live.workspaceId && p.sessionId === live.childId) {
        chainQueue.push(p)
        if (chainTimer === null) chainTimer = window.setTimeout(flushChain, 50)
        return
      }
      if (!cur || p.workspaceId !== cur.wsId || p.sessionId !== cur.sessionId) return
      deltaKey = cur.wsId + '::' + cur.sessionId
      throttle.push(p)
    })
    const offPending = window.car.onAuthzPending((p: AuthzPendingPush) => {
      flightRecord(runtimeFlightRef, p, { kind: 'authz-add', card: p }) // 批 B（S-03）：在途日志
      maybeNotify('authz', p.workspaceId, p.sessionId, p.requestId, { tool: p.tool }) // 批 D（ZS-12）：失焦 / 非当前会话才发
      const cur = openRef.current
      if (!cur || p.workspaceId !== cur.wsId || p.sessionId !== cur.sessionId) return
      // R-K2-1：队列化（requestId 幂等去重——多子 Agent/父请求并发在途各自成卡）
      setPendings((prev) => addPendingCard(prev, p))
    })
    // v0.20.0 提问窗口卡订阅（ask_user 挂起即推——当前会话过滤；收口 = question-resolved 显式推送）
    const offQuestion = window.car.onQuestionPending((p: QuestionPendingPush) => {
      flightRecord(runtimeFlightRef, p, { kind: 'question-add', card: p }) // 批 B（S-03）：在途日志
      maybeNotify('question', p.workspaceId, p.sessionId, p.requestId, { questions: p.questions.length }) // 批 D（ZS-12）
      const cur = openRef.current
      if (!cur || p.workspaceId !== cur.wsId || p.sessionId !== cur.sessionId) return
      setAskCards((prev) => addPendingCard(prev, p))
    })
    // 批 B（S-03）：提问卡收口显式订阅——逐卡清除（不再只靠提交动作或任意 turnEnd）
    const offQuestionResolved = window.car.onQuestionResolved((p: QuestionResolvedPush) => {
      flightRecord(runtimeFlightRef, p, { kind: 'question-remove', requestId: p.requestId })
      setAskCards((prev) => (prev.some((x) => x.requestId === p.requestId) ? prev.filter((x) => x.requestId !== p.requestId) : prev))
    })
    // 批 B（S-03）：运行时快照——宿主注册表为权威：等待卡与忙态整体对齐；(hostEpoch, rev) 新者胜，
    // 旧代次 / 旧修订一律丢弃
    const offRuntime = window.car.onSessionRuntime((r: SessionRuntimeState) => {
      flightRecord(runtimeFlightRef, r, { kind: 'snapshot', runtime: r })
      // 批 D（ZS-11）：全会话映射——宿主对任何活句柄都推快照（后台会话在跑 / 等待 / 收口）；
      // 旧代次快照丢弃，(hostEpoch, rev) 新者胜；非当前会话在收口（→ idle / faulted）时刷新其
      // 工作区会话清单（headSeq / lastEventAt——未读徽标与「按更新」排序的数据源，T-33 的后台面）
      if (r.hostEpoch >= hostEpochSeenRef.current) {
        const ck = runtimeKeyOf(r.workspaceId, r.sessionId)
        const prev = runtimeMapRef.current.get(ck)
        if (!prev || runtimeIsNewer({ hostEpoch: prev.hostEpoch, rev: prev.rev }, r)) {
          const next = new Map(runtimeMapRef.current)
          next.set(ck, r)
          setRuntimeMap(next)
          const cur = openRef.current
          const isCurrent = !!cur && cur.wsId === r.workspaceId && cur.sessionId === r.sessionId
          if (!isCurrent && prev && prev.phase !== r.phase && (r.phase === 'idle' || r.phase === 'faulted')) void refreshSessions(r.workspaceId)
        }
      }
      const cur = openRef.current
      if (!cur || r.workspaceId !== cur.wsId || r.sessionId !== cur.sessionId) return
      applyRuntime(r)
    })
    // 批 D（ZS-12）：系统通知点击 → 打开对应会话（与会话列表点开同一入口；未注册工作区如实提示不猜）
    const offNavigate = window.car.onNavigateSession((p: NavigateSessionPush) => {
      const ws = workspacesRef.current.find((w) => w.id === p.workspaceId)
      if (!ws) {
        setStatus(`通知指向未注册的工作区（${p.workspaceId}）——请先注册该工作区`)
        return
      }
      void openSessionById(ws, p.sessionId)
    })
    // DL 批（DL-5）：交付补发到桌面通知面——宿主对账补发后推送；经既有 notify:show 链发出（点击回到会话）。
    // 这是用户显式登记的投递，不走 ZS-12 的「窗口失焦才发」裁决
    const offDelivery = window.car.onDelivery((p: DeliveryPush) => {
      const wsId = p.workspaceId ?? openRef.current?.wsId
      if (!wsId) return
      void window.car
        .notifyShow({ title: p.title, body: p.body, workspaceId: wsId, sessionId: p.sessionId })
        .catch(() => { /* 通知是提醒面非功能面——失败不阻塞 */ })
    })
    // 批 B（S-04）：宿主进程状态——exited = 阻塞性故障条 + 清临时态（在途回合与等待卡随进程消失；
    // 恢复走 session:open 的 recoverInterrupted，不伪造 completed、不自动重放副作用）
    const offHost = window.car.onHostStatus((p: HostStatusPush) => {
      if (p.hostEpoch < hostEpochSeenRef.current) return // 旧代次状态丢弃
      if (p.hostEpoch > hostEpochSeenRef.current) setRuntimeMap(new Map()) // 批 D（ZS-11）：代次变更 = 全会话快照作废
      hostEpochSeenRef.current = p.hostEpoch
      setHostStatus(p)
      if (p.status !== 'exited') return
      runtimeAppliedRef.current = null
      runtimeFlightRef.current = null
      setRuntime(null) // 批 C（S-06）：快照作废 = 无运行回合（忙态随快照归零）
      setSendInFlight(false)
      throttle.reset() // 1.19.0：清流式缓冲（含在途未冲刷增量）
      setPendings([])
      setAskCards([])
      setAskDrafts({})
      setStatus(`宿主进程已退出（退出码 ${p.exitCode ?? '不可得'}）——在途回合与等待卡已中断；恢复不会自动重放任何操作`)
    })
    const offResolved = window.car.onAuthzResolved((p: AuthzResolvedPush) => {
      flightRecord(runtimeFlightRef, p, { kind: 'authz-remove', requestId: p.requestId }) // 批 B（S-03）：在途日志
      setPendings((prev) => {
        if (!prev.some((x) => x.requestId === p.requestId)) return prev
        if (p.outcome === 'timeout') setStatus('授权超时——内核默认拒绝（timeout-default-deny）')
        // 0.23.0（S-01）：cancelled = 停止终结等待卡或会话收口（0.23 前仅会话关闭一形）
        if (p.outcome === 'cancelled') setStatus('授权请求已取消（回合停止或会话关闭）')
        // 0.36.1（清单 C14②）：批准返回后复查否决——等待期间策略 / 规则已变，本次未执行（否决事实已落链）
        if (p.veto) setStatus(`已批准但未执行——${p.veto}`)
        return prev.filter((x) => x.requestId !== p.requestId)
      })
    })
    // B-2（D-B2-4）：HITL 接管卡订阅——detect 建/其余收卡；超时显式留痕（任务转 waiting 由模型报告）
    const offHitl = window.car.onBrowserHitl((p: BrowserHitlPush) => {
      if (p.phase === 'detect') setHitl(p)
      else {
        setHitl(null)
        if (p.phase === 'timeout') setStatus('浏览器接管超时（5 分钟）——结果已报告模型（hitl-timeout，不静默重试）')
      }
    })
    // T-23：自动更新状态机（available/downloaded/error 横幅 fail-visible；disabled = dev 形态不显）
    const offUpdate = window.car.onUpdateStatus((s: UpdateStatusPush) => setUpdate(s))
    return () => {
      offEvent()
      offDelta()
      offPending()
      offQuestion() // S-11：v0.20.0 起创建未退订——同处补齐（重挂载/热更新后重复收卡防线）
      offQuestionResolved()
      offRuntime()
      offNavigate()
      offDelivery()
      offHost()
      offResolved()
      offHitl()
      offUpdate()
      deltaThrottleRef.current = null
      throttle.reset() // 卸载即清在途冲刷（重挂载不得被上一轮定时器写入）
      chainReset()
      chainStreamResetRef.current = () => {}
      if (failStatusRef.current) {
        if (failStatusRef.current.timer !== null) clearTimeout(failStatusRef.current.timer)
        failStatusRef.current = null
      }
    }
  }, [fail, applyRuntime])

  // 0.25.0（ZS-8）：自动滚底迁「贴底跟随」布局副作用（见派生数据段——依赖行模型，须在其后声明）

  // ── 工作区/会话 ────────────────────────────────────────────────────────
  const pickWorkspace = async () => {
    setError(null)
    try {
      const w = await window.car.pickAndRegisterWorkspace()
      if (!w) return
      const all = await window.car.listWorkspaces()
      setWorkspaces(all)
      // v0.3-R1：新注册即展开（否则选中后在收起组里看不到会话）
      const next = [...new Set([...(expandedWs ?? all.map((x) => x.id)), w.id])]
      setExpandedWs(next)
      writeExpandedWs(next)
      await selectWorkspace(all.find((x) => x.id === w.id) ?? w)
    } catch (e) {
      fail(e)
    }
  }

  const addByPath = async () => {
    setError(null)
    try {
      const w = await window.car.registerWorkspaceByPath(manualPath.trim())
      setManualPath('')
      setWorkspaces(await window.car.listWorkspaces())
      const all = await window.car.listWorkspaces()
      const next = [...new Set([...(expandedWs ?? all.map((x) => x.id)), w.id])]
      setExpandedWs(next)
      writeExpandedWs(next)
      await selectWorkspace(w)
    } catch (e) {
      fail(e)
    }
  }

  const selectWorkspace = async (
    w: WorkspaceInfo,
    opts: { preserveOpenGeneration?: boolean; isStale?: () => boolean } = {},
  ) => {
    // 批 D（S-07）：外部切换工作区 = 在途打开一律作废；openSessionById 内部切换保留其在入口
    // 已取得的代次，避免「工作区加载完成先后」重新排列用户的打开顺序。
    if (!opts.preserveOpenGeneration) openLifecycle().invalidate()
    setSelected(w)
    setOpenId(null)
    openRef.current = null // 批 D（S-07）：当前会话作废——旧工作区旧会话的现场推送不得再写当前视图（只并入其自身投影）
    resetSessionWindowState() // 0.33.0：右栏 dock / 会话窗口偏好随工作区切换清空（按会话持久化，回来再载入）
    chainViewNonceRef.current++
    chainStreamResetRef.current()
    chainViewRef.current = null
    setChainView(null)
    setEvents([])
    setRetryableTurns([]) // S-10：重发列表随会话视图清空
    clearStream() // 1.19.0：换工作区清流式缓冲（跨会话临时态禁串）
    // 0.26.0 批 C（ZS-9）：无打开会话 = 输入框清空（草稿已按 ws::sid 存走，切回来再恢复）
    historyRef.current = historyInitial()
    setInput('')
    setFindOpen(false) // C3：查找条随会话视图收口
    setShowQMap(false) // C4：问题地图随会话视图收口
    setShowSwitcher(false)
    setFollow(followInitialState()) // 0.25.0（ZS-8）：无打开会话 = 回到贴底初态
    setWindowTurns(CHAT_WINDOW_TURNS)
    setUsage(null)
    setPendings([])
    setAskCards([]) // v0.20.0：换工作区清提问卡（跨会话交互态禁串；宿主 waiter 随会话生命周期收口）
    setAskDrafts({})
    setRuntime(null) // 批 C（S-06）：无打开会话 = 无运行时快照（忙态归零）
    setSendInFlight(false)
    try {
      const list = await window.car.listSessions(w.id)
      setSessionsByWs((prev) => ({ ...prev, [w.id]: list }))
      void refreshCaps(w.id)
      if (opts.isStale?.()) return
      // S5（D-S5-4）：池端点分组数据面（car.config modelPool——随工作区切换刷新）
      const m = await window.car.modelsMeta(w.id)
      if (opts.isStale?.()) return
      setMeta(m.meta)
      setPoolMembers(m.pool)
      setEndpointMeta(m.endpoint)
    } catch (e) {
      if (!opts.isStale?.()) fail(e) // 旧工作区加载失败不得覆盖新工作区的错误面
    }
  }

  // v0.3-R1：工作区分组展开/收缩——收缩是纯展示态（不打断当前会话/选中）；
  // 展开 = 补拉该工作区会话数据 + 未选中时选中（载入模型面/能力库）
  const updateExpanded = (ids: string[]): void => {
    setExpandedWs(ids)
    writeExpandedWs(ids)
  }
  const toggleWs = async (w: WorkspaceInfo) => {
    const base = expandedWs ?? workspaces.map((x) => x.id)
    if (base.includes(w.id)) {
      updateExpanded(base.filter((x) => x !== w.id))
    } else {
      updateExpanded([...base, w.id])
      if (!sessionsByWs[w.id]) void refreshSessions(w.id).catch(fail)
      if (selected?.id !== w.id) await selectWorkspace(w)
    }
  }

  // Z-1（0.13.0 / D-Z13-3）：会话内分叉——upToSeq 缺省 = 整链（会话头入口）；成功后刷新侧栏 + 自动打开子会话
  const forkSession = async (upToSeq?: number) => {
    if (!selected || !openId) return
    try {
      const r = await window.car.sessionFork(selected.id, openId, upToSeq)
      await refreshSessions(selected.id)
      setStatus(`已分叉 → ${r.childSessionId}（迁移 ${r.migrated} 件——父链 fork-out 已落链；子会话回到分叉点重新问，原链不动）`)
      await openSessionById(selected, r.childSessionId)
    } catch (e) {
      fail(e)
    }
  }

  /**
   * 0.26.0 批 C（C4）：改问法 = 从该 user 事件分叉 + 原文带入子会话输入框。
   * 原链一字不动（append-only）：子会话不含该条消息，原文只进输入框、不落链、不新建 turnId。
   */
  const rephrase = async (seq: number, text: string): Promise<void> => {
    if (!selected || !openId) return
    try {
      const r = await window.car.sessionFork(selected.id, openId, seq)
      await refreshSessions(selected.id)
      await openSessionById(selected, r.childSessionId)
      setComposerText(text)
      setStatus(`已按 seq ${seq} 分叉 → ${r.childSessionId}——原文已带入输入框，改完直接发送（原链一字不动）`)
    } catch (e) {
      fail(e)
    }
  }

  const openSessionById = async (ws: WorkspaceInfo, sessionId: string) => {
    setError(null)
    const cacheKey = ws.id + '::' + sessionId
    // 批 D（S-07）：代次必须在任何 await 之前分配——跨工作区的 list/models 加载先后不得重排
    // 用户的打开顺序。删除墓碑也纳入失效判定：删掉的会话即使迟到响应到达也不能复活。
    const ticket = openLifecycle().begin(cacheKey)
    const isStale = ticket.isStale
    try {
      // 0.25.0（ZS-8）：离开前记下当前会话读到的链 seq（贴底 = 链头；上翻中 = 脱钉锚点）——须在任何 await 前
      // （此刻 openRef 仍是被离开的会话）
      const prev = openRef.current
      if (prev) {
        const prevKey = prev.wsId + '::' + prev.sessionId
        readPosRef.current.set(prevKey, lastSeenSeqOf(followRef.current, projection().get(prevKey)?.at(-1)?.seq ?? null))
        writeSeen(kvStore(), seenKey(prev.wsId, prev.sessionId), readPosRef.current.get(prevKey) ?? null) // 批 D（ZS-13）：阅读位持久
        // 0.26.0 批 C（ZS-9）：离开前把当前输入存成该会话草稿（端侧元数据，不落链）
        writeDraft(kvStore(), draftKey(prev.wsId, prev.sessionId), inputRef.current)
        markDraft(prev.wsId, prev.sessionId, inputRef.current)
      }
      // v0.3-R1：会话可从任意展开的工作区分组点开——跨工作区先切换选中（数据/模型面随组载入）
      if (selected?.id !== ws.id) await selectWorkspace(ws, { preserveOpenGeneration: true, isStale })
      if (isStale()) return
      const store = projection()
      // 批 B（S-03）：打开在途日志——请求发出到响应落地之间到达的快照与卡片增删按到达序记下
      runtimeFlightRef.current = { key: cacheKey, log: [] }
      // 批 D（S-07）：打开对齐——以当前投影末位为游标增量打开（C8），响应与**应用响应时的最新投影**
      // 合并（seq 去重保序，禁用 await 前的旧引用）；有空洞 / 缺尾则从缺口游标续拉到宿主 headSeq，
      // 禁静默拼成假完整链。被更新一次打开取代的响应：事件仍并入该会话缓存，但不落地视图
      const aligned = await alignProjection({
        current: () => store.get(cacheKey),
        // 删除成功后，旧 open 的 merge/replace 都不得把墓碑会话重新写回投影。
        merge: (incoming) => openLifecycle().isDeleted(cacheKey) ? (store.get(cacheKey) ?? []) : store.merge(cacheKey, incoming),
        replace: (events) => openLifecycle().isDeleted(cacheKey) ? (store.get(cacheKey) ?? []) : store.replace(cacheKey, events),
        open: (afterSeq) => window.car.openSession(ws.id, sessionId, afterSeq),
        isStale,
      })
      if (aligned.stale || !aligned.reply) return
      const r = aligned.reply
      const mergedEvents = aligned.events as SessionEventDTO[]
      // 批 B（S-03）：运行时快照落地——等待卡 / 忙态以宿主注册表为权威（刷新、切走再回来不丢作答入口，
      // 在途回合不被误报空闲）；在途日志重放到响应快照上。须先于任何后续 await（缩小快照与现场的距离）
      const flight = runtimeFlightRef.current
      runtimeFlightRef.current = null
      const settled = settleOpenRuntime(r.runtime, flight && flight.key === cacheKey ? flight.log : [])
      runtimeAppliedRef.current = settled.version ? { key: cacheKey, version: settled.version } : null
      setPendings(settled.cards.pendings)
      setAskCards(settled.cards.askCards)
      setRuntime(settled.runtime) // 批 C（S-06）：运行中回合 / 起点 / 队列自此直读快照
      if (settled.runtime) {
        // 批 D（ZS-11）：打开响应的快照同样入全会话映射（侧栏徽标 / 组头聚合与当前会话同一份真值）
        const next = new Map(runtimeMapRef.current)
        next.set(runtimeKeyOf(ws.id, sessionId), settled.runtime)
        setRuntimeMap(next)
      }
      setSendInFlight(false) // 换会话：上一会话的发送在途保持作废
      openRef.current = { wsId: ws.id, sessionId }
      setView('chat')
      setOpenId(sessionId)
      // 0.33.0 会话窗口 P0：按会话载入右栏 dock（活动 tab）+ View tab / 过程折叠偏好
      const loadedDock = loadSessionWindowState(ws.id, sessionId)
      const curChain = chainViewRef.current
      if (!curChain || !loadedDock.tabs.some((t) => t.kind === 'subchain' && t.childId === curChain.childId)) {
        // 新会话的 dock 内没有同一子链 → 视图收口（若含 subchain tab 由 seeding effect 重新打开）
        chainViewNonceRef.current++
        chainStreamResetRef.current()
        chainViewRef.current = null
        setChainView(null)
      }
      // 0.26.0 批 C（ZS-9）：恢复该会话草稿（同批落地——草稿是端侧元数据，不落链）；历史态随会话复位
      historyRef.current = historyInitial()
      setInput(readDraft(kvStore(), draftKey(ws.id, sessionId)))
      // 0.34.0 P1-7/P1-9：按会话恢复原子引用胶囊 / Plan 模式与计划文档；本地待发队列与附件登记进度随会话复位
      const loadedRefs = readComposerRefs(kvStore(), ws.id, sessionId)
      composerRefsRef.current = loadedRefs
      setComposerRefs(loadedRefs)
      const loadedPlanMode = readPlanMode(kvStore(), ws.id, sessionId)
      planModeRef.current = loadedPlanMode
      setPlanModeState(loadedPlanMode)
      const loadedPlanDoc = readPlanDoc(kvStore(), ws.id, sessionId)
      planDocRef.current = loadedPlanDoc
      setPlanDocState(loadedPlanDoc)
      planArmedRef.current = null
      heldQueueRef.current = []
      setHeldQueue([])
      setAttachQueue([])
      attachBatchRef.current = { total: 0, done: 0, fulltext: 0, pathRef: 0 }
      setContentHits({})
      setEvents(mergedEvents)
      clearStream() // 1.19.0：换会话清流式缓冲（回放/重开会话不带上一会话临时态）
      // 0.25.0（ZS-8）：阅读位恢复 + 窗口复位——留有未读（上翻中离开 / 离开期间有新内容）则停在分隔线处并计未读；
      // 读到链头 / 无记录 = 贴底初态
      setWindowTurns(CHAT_WINDOW_TURNS)
      const seen = readPosRef.current.get(cacheKey) ?? null
      const head = mergedEvents.at(-1)?.seq ?? null
      const unreadLeft = seen !== null && head !== null && seen < head
      scrollToDividerRef.current = unreadLeft
      setFollow(unreadLeft ? { pinned: false, anchorSeq: seen } : followInitialState())
      // Z-1 延伸（0.15.0 / D-Z15-3）：子会话头分叉点行——fork-in 标记就在 open 返回 events 里，零额外请求
      setOpenForkPoint(forkPointFromEvents(mergedEvents))
      setRetryableTurns(r.recovery?.notExecutedTurns ?? []) // S-10：重发列表随打开落地（陈旧打开已在上方 return）
      setSessionModel(r.model)
      setContextWindow(r.contextWindow ?? null)
      // 思考档位护栏（2026-12-20）：随打开响应落地（缺席 = 旧宿主/假模型桥 → 全放行）
      setReasoningLimits(r.reasoningLimits ?? null)
      // 0.36.1（清单 C14②）：会话策略以宿主实际执行值为准——open 响应 policy = 句柄现值（重启后
      // 句柄按安全中心默认值重建，链上旧的 session/policy 不代表当前执行策略）。无句柄（只读回放 /
      // 旧宿主）才回退链上最近一次 session/policy，再无则安全中心默认值
      const polEvent = [...mergedEvents].reverse().find((e) => e.kind === 'system' && (e.payload as Record<string, unknown>)['type'] === 'session/policy')
      if (r.policy) {
        setPolicy(r.policy)
      } else if (polEvent) {
        setPolicy((polEvent.payload as Record<string, unknown>)['policy'] as SessionPolicyDTO)
      } else {
        window.car
          .securitySettingsGet()
          .then((s) => setPolicy(s.sessionDefaultPolicy))
          .catch(() => setPolicy('default'))
      }
      // S5（D-S5-3）：会话级思考档位 = 链上最近一次 model/set 的 reasoning 键
      const reEvent = [...mergedEvents].reverse().find((e) => e.kind === 'system' && (e.payload as Record<string, unknown>)['type'] === 'model/set' && typeof (e.payload as Record<string, unknown>)['reasoning'] === 'string')
      setSessionReasoning(reEvent ? ((reEvent.payload as Record<string, unknown>)['reasoning'] as 'off' | 'low' | 'medium' | 'high') : null)
      const usage = await window.car.sessionUsage(ws.id, sessionId)
      if (isStale()) return // 批 D（S-07）：用量拉取期间已被更新一次打开取代——旧会话的尾段不落到新会话视图
      setUsage(usage)
      setAskDrafts({}) // 等待卡本体已在上方按运行时快照落地（批 B）——此处仅清上一会话的草稿态
      // T-22（D-S6-7）：打开即恢复明示（禁静默补记——恢复报告随 open 返回，动作落 session/recover 叙事）
      // T-33（v0.3 终验 D2）：恢复横幅仅本进程首次打开显示——重开同会话幂等回显不重复打扰（链真值不变）
      if (r.recovery && (r.recovery.interruptedTurns > 0 || r.recovery.pendingAfterRecovery > 0)) {
        if (!recoveryShownRef.current.has(sessionId)) {
          recoveryShownRef.current.add(sessionId)
          setStatus(
            `打开即恢复：补记 interrupted turn ×${r.recovery.interruptedTurns}（合成 toolResult ×${r.recovery.syntheticToolResults}）——恢复后仍排队引导 ${r.recovery.pendingAfterRecovery} 条（不自动重跑；未执行输入在重发条）`,
          )
        }
      }
      if (r.modelError) setError(`模型未装配（turn 发送将被拒绝）：${r.modelError}`)
    } catch (e) {
      // 被取代 / 已删除的打开只默默退出：不得清掉新打开的在途日志，也不得把旧错误盖到当前会话。
      if (isStale()) return
      runtimeFlightRef.current = null
      fail(e)
    }
  }

  /** 新建会话并打开；initialText 给出 = P0-4 空会话 Hero「发送即新建会话 + 落链首条消息」。
   *  返回 true = 会话已创建（且有 initialText 时首条消息已被宿主受理）。 */
  const newSession = async (ws: WorkspaceInfo, initialText?: string): Promise<boolean> => {
    setError(null)
    try {
      const info = await window.car.createSession(ws.id)
      await refreshSessions(ws.id)
      setContextWindow(info.contextWindow ?? null)
      if (info.modelError) {
        setError(`会话已创建，但模型未装配（turn 发送将被拒绝）：${info.modelError}`)
      } else {
        setStatus('已新建会话（session-start 已落链）')
      }
      // 新建即打开（S5：会话绑定模型恢复语义 + ★ 默认模型应用面；非选中工作区先随组切换）
      await openSessionById(ws, info.sessionId)
      // S5（D-S5-4）：★ 默认模型 → 新会话应用（偏好本身不落链；应用 = 会话级 model/set 落链可解释）
      // K5-D-R1：默认值必须仍在当前有效选项内（端点/池/内置）——过期遗留默认不再覆盖装配锚点
      const target = defaultModelValid ? defaultModel : null
      if (target && !info.modelError) {
        try {
          // 随带的思考档位只带新会话可选的档（reasoningLimits state 此刻仍是上一会话的——用 create 响应判）
          const carry = isReasoningLevelAllowed(info.reasoningLimits, sessionReasoning) ? sessionReasoning ?? undefined : undefined
          await window.car.setSessionModel(ws.id, info.sessionId, target, undefined, carry)
          setSessionModel(target)
        } catch { /* 默认模型不可用 = 保留装配锚点，不阻塞 */ }
      }
      const text = initialText?.trim()
      if (!text) return true
      if (info.modelError) {
        setInput(text) // 模型未装配：会话已建并打开，文本回填输入框（修好模型后可手动发送）
        return false
      }
      // 0.33.0 会话窗口 P0-4：首条消息直接按权威会话 id 发送（此闭包里 openId 仍是旧值——不走 sendText 的闭包快照）
      try {
        const memOn = localStorage.getItem(`mem-inject:${info.sessionId}`) !== '0'
        await window.car.sendTurn(ws.id, info.sessionId, text, memOn)
        void window.car
          .listSessions(ws.id)
          .then((list) => setSessionsByWs((prev) => ({ ...prev, [ws.id]: list })))
          .catch(() => {})
        setStatus('已新建会话并发送首条消息（session-start + 首条 user 事件落链）')
        return true
      } catch (e) {
        fail(e)
        setInput(text)
        return false
      }
    } catch (e) {
      fail(e)
      return false
    }
  }

  const commitRename = async (ws: WorkspaceInfo, sessionId: string) => {
    setEditingId(null)
    const title = editTitle.trim()
    if (!title) return
    try {
      await window.car.renameSession(ws.id, sessionId, title)
      await refreshSessions(ws.id)
    } catch (e) {
      fail(e)
    }
  }

  /** 0.33.0 会话窗口 P0-1：会话头双击标题重命名（rename 落索引元数据，不落链） */
  const renameCurrent = async (title: string): Promise<void> => {
    if (!selected || !openId) return
    const t = title.trim()
    if (!t) return
    try {
      await window.car.renameSession(selected.id, openId, t)
      await refreshSessions(selected.id)
    } catch (e) {
      fail(e)
    }
  }

  const removeSession = async (ws: WorkspaceInfo, sessionId: string) => {
    setError(null)
    const deletedKey = ws.id + '::' + sessionId
    try {
      await window.car.deleteSession(ws.id, sessionId)
      // 先立墓碑再删投影：迟到响应 / 推送不能把它重建；不影响其它会话的在途打开。
      openLifecycle().remove(deletedKey)
      projection().delete(deletedKey) // C8：删除即弃投影缓存
      if (runtimeFlightRef.current?.key === deletedKey) runtimeFlightRef.current = null
      // 0.26.0 批 D（P2）：草稿键随会话作废（删除任意会话都清——不留孤儿端侧键，徽标同步摘除）
      clearDraft(kvStore(), draftKey(ws.id, sessionId))
      markDraft(ws.id, sessionId, '')
      // 删除完成时重新读取当前 key：期间若已打开 B，绝不能用函数入口的旧 openId 清掉 B。
      const current = openRef.current
      if (current?.wsId === ws.id && current.sessionId === sessionId) {
        openRef.current = null // 批 D（S-07）：已删会话的残留推送不得重建投影、不得写视图
        setOpenId(null)
        resetSessionWindowState()
        chainViewNonceRef.current++
        chainStreamResetRef.current()
        chainViewRef.current = null
        setChainView(null)
        setEvents([])
        setInput('') // 0.26.0 批 C（ZS-9）：会话已删——草稿键随会话作废，输入框清空
        setFindOpen(false)
        setShowQMap(false)
        setRetryableTurns([]) // S-10：已删会话的重发列表一并清空
        clearStream()
        setFollow(followInitialState()) // 0.25.0（ZS-8）：阅读位随会话作废
        readPosRef.current.delete(deletedKey)
        writeSeen(kvStore(), seenKey(ws.id, sessionId), null) // 批 D（ZS-13）：阅读位随会话作废
        setWindowTurns(CHAT_WINDOW_TURNS)
        setRuntime(null) // 批 C（S-06）：会话已删 = 运行时快照作废
        setSendInFlight(false)
      }
      await refreshSessions(ws.id)
      setStatus('会话已删除（delete 留痕，JSONL 保留）')
    } catch (e) {
      fail(e)
    }
  }

  // ── 0.29.0 批 D（ZS-13 / ZS-14）：会话管理动作 + 子链只读视图 ────────────────
  /** 删除确认条确认 → 执行删除 + 10 秒撤销条（撤销 = session:restore 翻回索引 deleted 标志含级联子链） */
  const confirmDeleteSession = async (): Promise<void> => {
    const target = confirmDelete
    if (!target) return
    setConfirmDelete(null)
    const ws = workspaces.find((w) => w.id === target.wsId)
    if (!ws) return
    const title = (sessionsByWs[target.wsId] ?? []).find((s) => s.sessionId === target.sessionId)?.title ?? '未命名会话'
    await removeSession(ws, target.sessionId)
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current)
    setUndoDelete({ wsId: target.wsId, sessionId: target.sessionId, title })
    undoTimerRef.current = setTimeout(() => {
      undoTimerRef.current = null
      setUndoDelete(null)
    }, UNDO_DELETE_MS)
  }
  const cancelConfirmDelete = (): void => setConfirmDelete(null)
  /** 撤销删除（10 秒窗口内）：索引标志翻回 + session/restore 叙事（链完整时） */
  const undoDeleteSession = async (): Promise<void> => {
    const target = undoDelete
    if (!target) return
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current)
      undoTimerRef.current = null
    }
    setUndoDelete(null)
    setError(null)
    try {
      const r = await window.car.restoreSession(target.wsId, target.sessionId)
      await refreshSessions(target.wsId)
      setStatus(`已撤销删除「${target.title}」${r.restored.length > 1 ? `（${r.restored.length} 个会话恢复，含级联子链）` : ''}——session/restore 叙事落链`)
    } catch (e) {
      fail(e)
    }
  }
  /** 置顶切换（索引面端侧元数据，不落链；置顶行恒排前） */
  const togglePinSession = async (ws: WorkspaceInfo, s: SessionInfo): Promise<void> => {
    setError(null)
    try {
      await window.car.setSessionMeta(ws.id, s.sessionId, { pinned: s.pinned !== true })
      await refreshSessions(ws.id)
      setStatus(s.pinned === true ? '已取消置顶（端侧列表态，不落链）' : '已置顶（端侧列表态，不落链）')
    } catch (e) {
      fail(e)
    }
  }
  /** 归档 / 取消归档（运行中归档由宿主按活句柄 busy 拒绝——fail-visible） */
  const setSessionArchived = async (ws: WorkspaceInfo, s: SessionInfo, archived: boolean): Promise<void> => {
    setError(null)
    // 0.34.0 P1-9：运行中（当前会话忙 / 有排队 / 待批 / 待答）归档 → 先弹「停止并归档」确认对话框
    if (archived && selected?.id === ws.id && openId === s.sessionId && (busy || turnQueue.length > 0 || pendings.length > 0 || askCards.length > 0)) {
      setArchiveStop({ ws, s, activeTurnId, queueCount: turnQueue.length, authzCount: pendings.length, askCount: askCards.length })
      return
    }
    try {
      await window.car.setSessionMeta(ws.id, s.sessionId, { archived })
      await refreshSessions(ws.id)
      setStatus(archived ? '已归档（主列表隐藏，归档区可见；端侧列表态，不落链）' : '已取消归档')
    } catch (e) {
      fail(e)
    }
  }
  /** 0.34.0 P1-9：「停止并归档」确认——abort 在途回合（锚定 activeTurnId）后立即归档；宿主仍 busy 拒绝则 fail-visible */
  const confirmArchiveStop = async (): Promise<void> => {
    const target = archiveStop
    if (!target) return
    setArchiveStop(null)
    setError(null)
    try {
      if (target.activeTurnId) {
        await window.car.abortTurn(target.ws.id, target.s.sessionId, target.activeTurnId)
        setStatus('已请求停止当前回合——正在归档…')
      }
      // abort 收口是异步的：宿主仍报 busy 时短暂重试（最多 4 次），仍失败则上抛 fail-visible
      let lastErr: unknown = null
      for (let i = 0; i < 4; i++) {
        try {
          await window.car.setSessionMeta(target.ws.id, target.s.sessionId, { archived: true })
          lastErr = null
          break
        } catch (e) {
          lastErr = e
          await new Promise((r) => setTimeout(r, 350))
        }
      }
      if (lastErr) throw lastErr
      await refreshSessions(target.ws.id)
      setStatus('已停止并归档（主列表隐藏，归档区可见；端侧列表态，不落链）')
    } catch (e) {
      fail(e)
    }
  }
  /** 子链实时视图加载：打开 = session:open 回放种子；子链仍在跑 → 实时跟随（事件 / 增量经订阅并入），
   *  已收口 → 只读快照。顺手用这份全量给当前父会话的尾部计数播种（零额外读盘） */
  const loadChainLive = async (workspaceId: string, parentSessionId: string, childId: string): Promise<void> => {
    const nonce = ++chainViewNonceRef.current
    const target = { workspaceId, childId, parentSessionId }
    chainAlignRef.current = 0
    chainStreamResetRef.current()
    setChainView(initChainLive(target))
    try {
      const r = await window.car.openSession(workspaceId, childId)
      if (chainViewNonceRef.current !== nonce) return
      const rt = runtimeMapRef.current.get(runtimeKeyOf(workspaceId, childId))
      setChainView((prev) => seedChainLive(prev && prev.childId === childId ? prev : initChainLive(target), target, r.events, chainRunningOf(r.events, rt), Date.now()))
      childParentRef.current.set(runtimeKeyOf(workspaceId, childId), parentSessionId)
      noteChildEvent(workspaceId, childId, r.events)
    } catch (e) {
      if (chainViewNonceRef.current !== nonce) return
      const err = e instanceof Error ? e.message : String(e)
      setChainView((prev) => (prev ? markChainError(prev, err) : prev))
    }
  }
  /** 子链对话视图（0.33.0 P0-3）：登记右栏 subchain tab；父会话未打开时先打开父会话（旧弹层可跨会话浮于任意会话之上） */
  const openChainView = async (workspaceId: string, parentSessionId: string, childId: string): Promise<void> => {
    const cur = openRef.current
    if (!cur || cur.wsId !== workspaceId || cur.sessionId !== parentSessionId) {
      const ws = workspacesRef.current.find((w) => w.id === workspaceId)
      if (ws) await openSessionById(ws, parentSessionId)
    }
    commitDock((prev) => openDockTab(prev, subchainTab(childId, parentSessionId)))
    await loadChainLive(workspaceId, parentSessionId, childId)
  }
  const closeChainView = (): void => {
    chainViewNonceRef.current++
    chainStreamResetRef.current()
    const cid = chainViewRef.current?.childId
    chainViewRef.current = null
    setChainView(null)
    commitDock((prev) => {
      const t = prev.tabs.find((x) => x.kind === 'subchain' && (cid === undefined || x.childId === cid))
      return t ? closeDockTab(prev, t.id) : prev
    })
  }
  /** 0.33.0 P0-3：右栏 tab 关闭（子链 tab 同步收口 chain-live 单例） */
  const closeDockTabById = (id: string): void => {
    const t = dockRef.current.tabs.find((x) => x.id === id)
    if (t?.kind === 'subchain' && chainViewRef.current?.childId === t.childId) {
      chainViewNonceRef.current++
      chainStreamResetRef.current()
      chainViewRef.current = null
      setChainView(null)
    }
    commitDock((prev) => closeDockTab(prev, id))
  }
  // 0.32.0 翻案⑧（S1）：缺口补拉——并入后 seq 有空洞 = 整链重拉合并（有界：CHAIN_LIVE_MAX_ALIGN 轮仍缺 = error）。
  // 补拉后缺口值可能不变（同一 seq 仍缺）——用计数器驱动下一轮，deps 不能只看 gap 值
  const [chainAlignTick, setChainAlignTick] = useState(0)
  useEffect(() => {
    const v = chainView
    if (!v || v.gap === null || v.mode === 'error' || v.mode === 'loading') return
    if (chainAlignRef.current >= CHAIN_LIVE_MAX_ALIGN) {
      setChainView(markChainAlignFailed(v, CHAIN_LIVE_MAX_ALIGN))
      return
    }
    chainAlignRef.current++
    const nonce = chainViewNonceRef.current
    const target = { workspaceId: v.workspaceId, childId: v.childId, parentSessionId: v.parentSessionId }
    void window.car
      .openSession(v.workspaceId, v.childId)
      .then((r) => {
        if (chainViewNonceRef.current !== nonce) return
        const cur = chainViewRef.current
        if (!cur || cur.childId !== v.childId) return
        const rt = runtimeMapRef.current.get(runtimeKeyOf(v.workspaceId, v.childId))
        const next = seedChainLive(cur, target, r.events, chainRunningOf(r.events, rt), cur.loadedAt ?? Date.now())
        setChainView(next)
        if (next.gap !== null) setChainAlignTick((t) => t + 1) // 仍缺 → 再拉一轮（有界）
      })
      .catch((e: unknown) => {
        if (chainViewNonceRef.current !== nonce) return
        setChainView((prev) => (prev && prev.childId === v.childId ? markChainError(prev, e) : prev))
      })
  }, [chainView?.gap, chainView?.childId, chainAlignTick])

  // 0.33.0 会话窗口 P0-3：右栏活动 tab = 子链时确保 chain-live 已播种（从 localStorage 恢复 subchain tab / 切回子链 tab）
  useEffect(() => {
    if (!selected || !openId) return
    if (!isDockVisible(dockRef.current)) return
    const t = activeDockTabOf(dockRef.current)
    if (!t || t.kind !== 'subchain') return
    if (chainViewRef.current?.childId === t.childId) return
    void openChainView(selected.id, t.parentSessionId, t.childId)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅随活动 tab / 会话变化触发（openChainView 每次渲染新闭包）
  }, [dock.activeId, dock.tabs.length, dock.collapsed, selected?.id, openId])

  // ── turn / 授权 / 模型 ────────────────────────────────────────────────
  // S6（D-S6-2）：会话级记忆注入开关（localStorage 端侧偏好，默认开——与 ★ 默认模型同手法）
  const memInjectKey = openId ? `mem-inject:${openId}` : ''
  const memoryInjectOn = openId ? localStorage.getItem(memInjectKey) !== '0' : false
  const toggleMemoryInject = (): void => {
    if (!openId) return
    localStorage.setItem(memInjectKey, memoryInjectOn ? '0' : '1')
    setStatus(memoryInjectOn ? '记忆注入已关（本会话后续新 turn 不再注入——已注入行保留在链）' : '记忆注入已开（下个 turn 首次注入生效）')
    setMemInjectTick((v) => v + 1)
  }
  const [memInjectTick, setMemInjectTick] = useState(0)
  void memInjectTick

  /**
   * F-P4（0.21.1）：发文本核心（input 框 send 与任务徽标一键接回复用——busy 时宿主自动走 steer FIFO）。
   * 1.27.4/0.23.0（S-10）：retryOf 给出 = 重发为新回合（宿主落 turn/retry 叙事并校验 interrupted 态）；
   * 返回 true = 宿主已受理（回包/steer 均算）——调用方可据此清理重发列表。
   * 0.24.0（ZS-1）：resumeQueue = 「入队并继续」（队列暂停态下发送时解除暂停并按落链序续跑）。
   * 0.25.0（ZS-8）：脱钉态下发送即回到最新——上翻保护只针对「自己来的新内容」，刚发出的消息不得落在视口外
   * （审批 / 作答不在内：用户没离开正在读的东西）。
   */
  const sendText = async (raw: string, retryOf?: { turnId: string; seq: number }, opts: { resumeQueue?: boolean } = {}): Promise<boolean> => {
    if (!selected || !openId || !raw.trim()) return false
    setError(null)
    const text = raw.trim()
    const target = { wsId: selected.id, sessionId: openId }
    // 先滚到当前底（用户消息落链后由贴底 effect 接续跟到新底）
    const next = followOnSend(followRef.current)
    if (next !== followRef.current) {
      if (!followRef.current.pinned) scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight })
      setFollow(next)
    }
    // 批 C（S-06）：发送在途保持——点击到回包之间忙态不落空（禁双发；回包落地即由快照接管）
    setSendInFlight(true)
    try {
      const r = await window.car.sendTurn(target.wsId, target.sessionId, text, memoryInjectOn, retryOf, opts.resumeQueue === true ? true : undefined)
      // 2026-12-21 会话命名：首条消息被宿主受理即刷会话列表——自动标题立刻上屏（旧口径等 turn 收口才刷新，
      // 新建会话在整个首回合执行期间一直挂「未命名会话」）
      void window.car
        .listSessions(target.wsId)
        .then((list) => setSessionsByWs((prev) => ({ ...prev, [target.wsId]: list })))
        .catch(() => {})
      // 回包自带权威快照（与推送不保序——两路同走新者胜）；已切走的会话回包不落地
      // （其运行时态随下次 session:open 重建）——发送本身已被宿主受理
      if (openRef.current?.wsId !== target.wsId || openRef.current.sessionId !== target.sessionId) return true
      if (r.runtime) applyRuntime(r.runtime)
      if (r.steer) {
        setStatus(
          r.runtime?.queuePaused === true
            ? '已入队——队列处于暂停态（继续队列后才执行；也可对待执行消息逐条撤回）'
            : '引导会话，消息将被发出但模型不会中断（排队消息按落链序在当前 turn 收口后续跑）',
        )
      }
      return true
    } catch (e) {
      fail(e)
      if (!retryOf) setInput(text) // 失败回填——文本不丢（重发原文留在重发列表，不回填输入框）
      return false
    } finally {
      // 仍在目标会话才清在途标志（切走时 openSessionById 已清——不清掉新会话的在途发送）
      if (openRef.current?.wsId === target.wsId && openRef.current.sessionId === target.sessionId) setSendInFlight(false)
    }
  }

  /** S-10：重发为新回合——新 turnId + turn/retry 叙事锚定来源；原 interrupted 链不改写，不自动重跑 */
  const retryTurn = async (item: NotExecutedTurn): Promise<void> => {
    const ok = await sendText(item.text, { turnId: item.turnId, seq: item.seq })
    if (ok) {
      setRetryableTurns((prev) => prev.filter((x) => x.turnId !== item.turnId))
      setStatus(`已重发为新回合（retryOf ${item.turnId}）——原中断链不改写`)
    }
  }

  /** 0.34.0 P1-7：本地待发队列（deliveryMode=queue 时的端侧排队；当前回合收口后按序自动发送） */
  const heldSendingRef = useRef(false)
  const pushHeldQueue = (text: string): void => {
    const item: LocalQueuedItem = { id: `hq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, text }
    setHeldQueue((prev) => {
      const next = [...prev, item]
      heldQueueRef.current = next
      return next
    })
  }
  /** 发送拼装：原子引用胶囊 + Plan 模式前缀（仅用户主动 send 走；重发 / 继续等系统动作不注入） */
  const composeUserPayload = (text: string): string => {
    const withRefs = composeSendText(text, composerRefsRef.current)
    return applyPlanMode(withRefs, planModeRef.current && !text.startsWith('/'))
  }
  const clearComposerRefs = (): void => {
    composerRefsRef.current = []
    setComposerRefs([])
  }
  /** 0.34.0 P1-7：附件登记在途（queued / adding）→ 发送禁用（等登记凭证齐备再发） */
  const attachPending = attachQueue.some((x) => x.status === 'queued' || x.status === 'adding')

  const send = async (opts: { resumeQueue?: boolean } = {}) => {
    if (!selected || !openId || !input.trim()) return
    if (attachPending) {
      setStatus('附件登记中——等队列清空后再发送（凭证齐备才落链）')
      return
    }
    const text = input.trim()
    // 0.24.0（ZS-1）：队列暂停态——先确认「入队并继续 / 先处置队列」（不静默续跑、不静默清空）
    if (opts.resumeQueue !== true && queueBanner.paused) {
      setQueueConfirm(text)
      setInput('')
      return
    }
    const payload = composeUserPayload(text)
    // 0.34.0 P1-7：投递模式 = 排队（忙时本地暂存，当前回合收口后自动发；引导模式缺省 = 立即入宿主队列）
    if (deliveryModeRef.current === 'queue' && busy && opts.resumeQueue !== true) {
      if (planModeRef.current) {
        const afterSeq = events.reduce((m, e) => Math.max(m, e.seq), 0)
        planArmedRef.current = { wsId: selected.id, sid: openId, afterSeq }
        setPlanMode(false)
      }
      setInput('')
      clearComposerRefs()
      setQueueConfirm(null)
      pushHeldQueue(payload)
      setStatus('已加入本地排队——当前回合收口后自动发送（可在 Queue dock 编辑 / 移除）')
      return
    }
    setInput('')
    clearComposerRefs()
    setQueueConfirm(null)
    if (planModeRef.current && !text.startsWith('/')) {
      const afterSeq = events.reduce((m, e) => Math.max(m, e.seq), 0)
      planArmedRef.current = { wsId: selected.id, sid: openId, afterSeq }
      setPlanMode(false)
    }
    await sendText(payload, undefined, opts)
  }

  // 0.34.0 P1-7：本地待发队列自动续发（当前回合收口 → 发队首；在途锁防双发）
  useEffect(() => {
    if (heldSendingRef.current || !selected || !openId || busy || queueBanner.paused) return
    const q = heldQueueRef.current
    if (q.length === 0) return
    const [first, ...rest] = q
    heldQueueRef.current = rest
    setHeldQueue(rest)
    heldSendingRef.current = true
    void sendText(first!.text).finally(() => {
      heldSendingRef.current = false
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 队列续发只随忙态 / 队列变化驱动；sendText 取当次闭包
  }, [busy, heldQueue, openId, selected?.id, queueBanner.paused])

  // 0.34.0 P1-9：Plan 模式——发送后回合收口，取本轮 assistant 正文存为计划文档并开右栏「计划」页签审阅
  useEffect(() => {
    const armed = planArmedRef.current
    if (!armed || !selected || !openId || armed.wsId !== selected.id || armed.sid !== openId || busy) return
    const agent = [...events].reverse().find((e) => e.kind === 'assistant' && e.seq > armed.afterSeq && e.meta?.['source'] !== 'continuation' && e.meta?.['source'] !== 'wrapup')
    if (!agent) return
    const raw = agent.payload
    const text = typeof raw === 'string' ? raw : raw && typeof raw === 'object' ? String((raw as { text?: unknown }).text ?? '') : ''
    if (!text.trim()) return
    planArmedRef.current = null
    setPlanDoc({ text: text.trim(), status: 'draft', updatedAt: Date.now() })
    commitDock((prev) => openDockTab(prev, planTab()))
    setStatus('计划已生成——右栏「计划」页签审阅（批准执行 / 修改意见 / 放弃）')
    // eslint-disable-next-line react-hooks/exhaustive-deps -- commitDock / setPlanDoc 为端侧动作，随事件/忙态触发
  }, [busy, events, openId, selected?.id])

  /** ZS-1：确认条——「入队并继续」（新消息入队尾 + 解除暂停：先跑完原排队消息，再跑这条） */
  const confirmQueueSend = async (): Promise<void> => {
    const text = queueConfirm
    setQueueConfirm(null)
    if (!text) return
    const payload = composeUserPayload(text)
    clearComposerRefs()
    if (planModeRef.current && !text.startsWith('/') && selected && openId) {
      planArmedRef.current = { wsId: selected.id, sid: openId, afterSeq: events.reduce((m, e) => Math.max(m, e.seq), 0) }
      setPlanMode(false)
    }
    await sendText(payload, undefined, { resumeQueue: true })
  }

  /** ZS-1：确认条——「先处置队列」（不发送：文本回填输入框，不丢） */
  const dismissQueueConfirm = (): void => {
    const text = queueConfirm
    setQueueConfirm(null)
    if (text) setInput(text)
    setStatus('未发送——输入已回填；先处置排队消息（继续队列 / 逐条撤回）')
  }

  // 0.24.0（ZS-1）：确认条失效回收——队列不再暂停（已继续 / 已撤空）或切换会话时，待确认文本回填输入框（不丢）
  useEffect(() => {
    if (queueConfirm === null || queueBanner.paused) return
    const text = queueConfirm
    setQueueConfirm(null)
    setInput((v) => (v.trim() ? v : text))
  }, [queueConfirm, queueBanner.paused])
  useEffect(() => {
    if (queueConfirm === null) return
    setInput((v) => (v.trim() ? v : queueConfirm))
    setQueueConfirm(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在会话切换时回收（队列态变化由上一 effect 承接）
  }, [openId])

  /** ZS-1：【继续队列】——解除暂停并按落链序续跑（宿主 resumeQueue：执行中只解除暂停） */
  const resumeQueue = async (): Promise<void> => {
    if (!selected || !openId) return
    setError(null)
    try {
      const r = await window.car.turnResume(selected.id, openId)
      setStatus(r.resumed > 0 ? `已继续队列——按落链序续跑 ${r.resumed} 条排队消息` : '队列已空——无可续跑的排队消息')
    } catch (e) {
      fail(e)
    }
  }

  /** ZS-2：撤回排队消息——内核唯一写入点（不执行且不进模型上下文；原文留链，审计页可查） */
  const retractQueued = async (turnId: string): Promise<boolean> => {
    if (!selected || !openId) return false
    setError(null)
    try {
      const r = await window.car.turnRetract(selected.id, openId, turnId)
      setStatus(`已撤回排队消息（seq ${r.seq}）——不再执行、不进模型上下文；原文审计页可查`)
      return true
    } catch (e) {
      fail(e)
      return false
    }
  }

  /** ZS-2：编辑排队消息 = 撤回原条 + 原文带回输入框（append-only——已落链的 user 事件不改写） */
  const editQueued = async (turnId: string, text: string): Promise<void> => {
    if (!(await retractQueued(turnId))) return
    setInput(text)
    setStatus('已撤回原排队消息——原文已带回输入框，编辑后重新发送')
  }

  /** ZS-3：失败 / 截断回合——【重发为新回合】（retryOf 锚定来源；原收口不改写；宿主校验收口态白名单） */
  const retryFailedTurn = async (src: { turnId: string; seq: number; text: string }): Promise<void> => {
    if (await sendText(src.text, { turnId: src.turnId, seq: src.seq })) {
      setStatus(`已重发为新回合（retryOf ${src.turnId}）——原收口不改写`)
    }
  }

  /** ZS-3：【复制成因】（剪贴板不可用 = 显式提示，禁静默） */
  const copyCause = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setStatus('成因已复制到剪贴板')
    } catch {
      setStatus('复制失败——剪贴板不可用（成因文本可在审计页 turnEnd 事件查看）')
    }
  }

  const stop = async () => {
    if (!selected || !openId) return
    // 空闲不惊动宿主：abortTurn 缺省 expectedTurnId 时跳过锚定校验，会在无回合时误置 abort 旗标
    // （宿主头注：idle 误置 aborted 会杀掉后续排队回合）并谎报「已请求停止」。有排队回合时仍要下
    // 宿主（停止 = 中断当前回合 + 暂停队列）
    if (!busy && turnQueue.length === 0) {
      setStatus('当前无运行中回合')
      return
    }
    try {
      // 0.23.0（S-01/#3）：期望回合锚定——批 C（S-06）起取自运行时快照 activeTurnId（权威；
      // 此前由「最早的未闭合 user」推断）。宿主不符不误停新回合
      const r = await window.car.abortTurn(selected.id, openId, activeTurnId ?? undefined)
      setStatus(
        r.settled === 'aborted'
          ? '已请求停止——等待内核 abort 收口'
          : r.settled === 'activeChanged'
            ? '停止目标已换回合——当前回合未打断'
            : '当前无运行中回合',
      )
    } catch (e) {
      fail(e)
    }
  }

  const respond = async (decision: 'once' | 'session' | 'deny', requestId: string, note?: string) => {
    if (!selected || !openId) return
    try {
      // 0.12.0（D-V12-3）：附注随决策（内核 1.25.1 决策事件 payload +note 单事件审计面）
      // 0.23.0（S-02）：迟到作答（等待卡已超时/已取消终结）= alreadySettled——零副作用，fail-visible 提示
      const r = await window.car.respondAuthz(selected.id, openId, requestId, decision, note)
      if (r.outcome === 'alreadySettled') setStatus('该授权请求已终结（超时/已取消）——本次作答未生效')
      setPendings((prev) => prev.filter((x) => x.requestId !== requestId))
      setAuthzSel((prev) => { const n = new Set(prev); n.delete(requestId); return n })
      setAuthzNotes((prev) => { const n = { ...prev }; delete n[requestId]; return n })
    } catch (e) {
      fail(e)
    }
  }

  // 0.12.0（D-V12-3）：批量多选扇出——单会话队列内勾选，逐卡顺序 respondAuthz（链上恒逐卡决策事件）；
  // 首败 fail-visible 停扇红条（剩余卡保持 pending 逐卡重决）
  const respondBatch = async (decision: 'once' | 'session' | 'deny') => {
    if (!selected || !openId || authzSel.size === 0) return
    const ids = pendings.filter((p) => authzSel.has(p.requestId)).map((p) => p.requestId)
    const note = authzBatchNote.trim() ? authzBatchNote.trim().slice(0, 500) : undefined
    for (const id of ids) {
      try {
        await respond(decision, id, note)
      } catch (e) {
        fail(e)
        return
      }
    }
    setAuthzBatchNote('')
    setAuthzSel(new Set())
  }

  // ── v0.20.0 提问窗口（ask_user 内联卡——选项点击 + 自由输入 + 附注；整卡一次提交） ──

  /** 选项点选（单选 = 换选/再点取消；多选 = 数组增删——preview 仅单选消费，宿主侧互斥校验兜底） */
  const toggleAskOption = (requestId: string, qi: number, label: string, multi: boolean): void => {
    setAskDrafts((prev) => {
      const d = prev[requestId] ?? EMPTY_ASK_DRAFT
      const cur = d.selected[qi] ?? []
      const next = multi ? (cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label]) : cur.includes(label) ? [] : [label]
      return { ...prev, [requestId]: { ...d, selected: { ...d.selected, [qi]: next } } }
    })
  }

  const setAskOther = (requestId: string, qi: number, text: string): void => {
    setAskDrafts((prev) => {
      const d = prev[requestId] ?? EMPTY_ASK_DRAFT
      return { ...prev, [requestId]: { ...d, other: { ...d.other, [qi]: text } } }
    })
  }

  const setAskNote = (requestId: string, qi: number, text: string): void => {
    setAskDrafts((prev) => {
      const d = prev[requestId] ?? EMPTY_ASK_DRAFT
      return { ...prev, [requestId]: { ...d, note: { ...d.note, [qi]: text } } }
    })
  }

  /** 整卡提交（逐问必答门在按钮 disabled；答复按 questions 序对齐——宿主净化后落 toolResult） */
  const submitAsk = async (card: QuestionPendingPush): Promise<void> => {
    if (!selected || !openId) return
    const draft = askDrafts[card.requestId] ?? EMPTY_ASK_DRAFT
    const answers: QuestionAnswerInput[] = card.questions.map((_, i) => {
      const sel = draft.selected[i] ?? []
      const other = (draft.other[i] ?? '').trim()
      const note = (draft.note[i] ?? '').trim()
      return {
        ...(sel.length ? { selected: sel } : {}),
        ...(other ? { other } : {}),
        ...(note ? { note } : {}),
      }
    })
    try {
      await window.car.questionRespond(selected.id, openId, card.requestId, answers)
      setAskCards((prev) => prev.filter((x) => x.requestId !== card.requestId))
      setAskDrafts((prev) => {
        const n = { ...prev }
        delete n[card.requestId]
        return n
      })
      setStatus(`已作答 ${answers.length} 问并交回模型（toolResult 落链——审计页问答对可查）`)
    } catch (e) {
      fail(e)
    }
  }

  const [sessionReasoning, setSessionReasoning] = useState<'off' | 'low' | 'medium' | 'high' | null>(null)
  /** 思考档位护栏（2026-12-20，见 shared/reasoning-limits.ts）：null = 无约束面（旧宿主/假模型桥） */
  const [reasoningLimits, setReasoningLimits] = useState<ReasoningLimitsDTO | null>(null)
  /** 换模型/换窗口随带的思考档位：只带当前可选的档——被拦的档不随带（不让一次换模型整调用被拒） */
  const reasoningCarry = (): 'off' | 'low' | 'medium' | 'high' | undefined =>
    isReasoningLevelAllowed(reasoningLimits, sessionReasoning) ? sessionReasoning ?? undefined : undefined

  const switchModel = async (m: string, winOverride?: number | null) => {
    if (!selected || !openId || !m.trim()) return
    // winOverride 显式传入（条目声明窗口）优先；未传 = 手选窗口声明（windowSel）
    const win = winOverride !== undefined ? winOverride : windowSel
    try {
      await window.car.setSessionModel(selected.id, openId, m.trim(), win ?? undefined, reasoningCarry())
      setSessionModel(m.trim())
      if (win) setContextWindow(win)
      setShowModelMenu(false)
      setModelSearch('')
    } catch (e) {
      fail(e)
    }
  }

  const switchReasoning = async (e: 'off' | 'low' | 'medium' | 'high') => {
    if (!selected || !openId) return
    // 思考档位护栏：被拦的档不发起调用（按钮已 disabled——此处兜底键盘/陈旧渲染路径；宿主守卫仍是权威）
    if (!isReasoningLevelAllowed(reasoningLimits, e)) {
      setError(`CAR-E-DESKTOP: ${reasoningLimits?.levels.find((l) => l.effort === e)?.reason ?? `思考程度 ${e} 不可用`}`)
      return
    }
    try {
      await window.car.setSessionModel(selected.id, openId, sessionModel ?? '', windowSel ?? undefined, e)
      setSessionReasoning(e)
      setStatus(`思考程度 → ${e === 'off' ? '关（不下发 reasoning_effort）' : e}（model/set 已落链）`)
    } catch (err) {
      fail(err)
    }
  }

  const compactSession = async () => {
    if (!selected || !openId) return
    setError(null)
    try {
      const r = await window.car.compactNow(selected.id, openId)
      setStatus(`历史已压缩：seq=${r.seq}，折叠 ${r.compactedEvents} 条事件（context/compact 已落链）`)
      void window.car.sessionUsage(selected.id, openId).then(setUsage).catch(fail)
    } catch (e) {
      // 0.26.0 批 D（P3）：内核 fail-visible 兜底保留；无可压缩区间映射为友好主文案（错误码留尾，便于定位/测试）
      const raw = (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
      if (raw.includes('CAR-E-COMPACT-NORANGE')) {
        setError('当前会话太短，暂无可压缩区间（保护段 = 首个 system + 最近 4 回合）· CAR-E-COMPACT-NORANGE')
      } else {
        fail(e)
      }
    }
  }

  /** C5 `/export`：取证包导出（读回重验——断链即锁定） */
  const exportAudit = async (): Promise<void> => {
    if (!selected || !openId) return
    setError(null)
    try {
      const r = await window.car.auditExport(selected.id, openId)
      setStatus(`取证包已导出并读回重验 ${r.ok ? 'PASS' : 'FAIL'} · ${r.files.length} 文件 · ${r.eventCount} 事件 → ${r.dir}`)
    } catch (e) {
      fail(e)
    }
  }

  const switchPolicy = async (p: SessionPolicyDTO) => {
    if (!selected || !openId) return
    setError(null)
    setShowPolicy(false)
    try {
      await window.car.setSessionPolicy(selected.id, openId, p)
      setPolicy(p)
      setStatus(`会话策略 → ${p === 'default' ? '默认安全' : p === 'session' ? '会话内放行' : '只读模式'}（session/policy 已落链）`)
    } catch (e) {
      fail(e)
    }
  }

  // ── 渲染 ──────────────────────────────────────────────────────────────
  // v0.3-R1：派生——选中工作区的会话（审计页等视图数据源）+ 展开集合
  const sessions = selected ? (sessionsByWs[selected.id] ?? []) : []
  // 0.33.0 会话窗口 P0：会话头部标题源 / 子链 View tab 数据源
  const currentSession = openId ? (sessions.find((s) => s.sessionId === openId) ?? null) : null
  const subchains = openId ? sessions.filter((s) => s.parentSessionId === openId) : []
  const expandedSet = new Set(expandedWs ?? workspaces.map((w) => w.id))
  // 运行回合 = 快照 activeTurnId；仅发送在途且尚无活动回合时取乐观值（新消息的 user 事件可先于
  // 快照到达——不让运行中的消息闪待执行徽标；回包/推送的快照一到即接管）
  // 0.25.0（ZS-17）：投影按依赖 memo——输入框击键 / 500ms 秒表等重渲不再全量重建行模型
  // CR-2：多轮 Run 的段头表与「回合 → Run / 轮号」映射（链上派生；投影与工具分组的 Run 维度共用）
  const runHeads = useMemo(() => runsOf(events), [events])
  const runTurns = useMemo(() => runTurnsOf(runHeads), [runHeads])
  const { items, routing } = useMemo(() => buildChatItems(events, activeTurnId ?? (sendInFlight ? optimisticRunningTurn(events) : undefined), showThinking, runHeads), [events, activeTurnId, sendInFlight, showThinking, runHeads])
  // v0.20.0：待办态（todo_write 链投影——最新调用全量覆写即真值；面板为纯展示面）
  const todoState: TodoState | null = todoRowsFrom(events)
  // 0.28：会话生成文件（fs_write 成功结果的纯投影——产出区文件条；正式产出在前、草稿在后；abs = 按工作区根解析）
  const generatedFiles = useMemo(
    () => sortForDisplay(generatedFilesOf(events)).map((f) => ({ ...f, abs: selected ? resolveViewerPath(selected.path, f.path) : f.path })),
    [events, selected],
  )
  // 0.30.0 批 E（E1 / ZS-16）：本会话文件变更清单（fs_write / fs_delete 成功结果的纯投影——回合级摘要行 / 会话级清单 / 查看变更锚同源）
  const fileChanges = useMemo(() => fileChangesOf(events), [events])
  // CW-1：文件停靠页「本会话改过」小点判据（变更投影归一键集，与面板 POSIX 相对路径同口径）
  const changedPathSet = useMemo(() => new Set(fileChanges.map((c) => c.key)), [fileChanges])
  // CW-4：停靠面联动——产出 / 变更行「在文件面板中定位」（开 files tab + 逐级展开到该文件 + 行闪烁）
  const [fileLocate, setFileLocate] = useState<{ path: string; signal: number } | null>(null)
  const locateInFilePanel = (rawPath: string): void => {
    if (!selected) return
    const root = selected.path.replace(/\\/g, '/').replace(/\/+$/, '')
    let rel = rawPath.replace(/\\/g, '/')
    if (rel.startsWith(root + '/')) rel = rel.slice(root.length + 1)
    rel = rel.replace(/^(?:\.\/)+/, '')
    setFilesOpen(true)
    setFileLocate((prev) => ({ path: rel, signal: (prev?.signal ?? 0) + 1 }))
  }
  // CW-3：待你处理聚合（待批 / 待答 / 故障——读运行时快照，不伪造）
  const pendingCountOf = (wsId: string): number => {
    let n = 0
    for (const s of sessionsByWs[wsId] ?? []) {
      const rt = runtimeMap.get(runtimeKeyOf(wsId, s.sessionId))
      if (rt && (rt.pendingAuthz.length > 0 || rt.pendingQuestions.length > 0 || rt.lastFault)) n++
    }
    return n
  }
  // CW-3（Q-CW2）：用此文件开始 = 显式新建会话 + 打开预览（落链 file/preview；绝不后台静默建会话）
  const startWithFile = async (ws: WorkspaceInfo, relPath: string): Promise<void> => {
    setError(null)
    try {
      const info = await window.car.createSession(ws.id)
      await refreshSessions(ws.id)
      await openSessionById(ws, info.sessionId)
      setViewer({ workspaceId: ws.id, sessionId: info.sessionId, path: resolveViewerPath(ws.path, relPath), source: 'attach' })
      setStatus('已新建会话并打开文件预览（file/preview 落链）')
    } catch (e) {
      fail(e)
    }
  }
  const turnChanges = useMemo(() => changesByTurn(fileChanges), [fileChanges])
  // T-MP：显示文件修改过程——过滤 fs_write/fs_delete 工具卡（fs_read 保留；pendingCount 只数 msg 不受影响）
  const visibleItems = useMemo(
    () => (showFsCards ? items : items.filter((it) => !(it.kind === 'tool' && (it.card.tool === 'fs_write' || it.card.tool === 'fs_delete')))),
    [items, showFsCards],
  )
  // 0.25.0（ZS-8）：窗口化——只渲染最近 K 回合（「显示更早」向上补页；窗口起点恒为 user 行）
  const windowStart = windowStartIndex(visibleItems, windowTurns)
  const windowed = useMemo(() => (windowStart === 0 ? visibleItems : visibleItems.slice(windowStart)), [visibleItems, windowStart])
  const earlierTurns = useMemo(() => (windowStart === 0 ? 0 : countTurns(visibleItems) - countTurns(windowed)), [visibleItems, windowed, windowStart])
  // 0.25.0（ZS-6）：连续工具段分组（总开关在个性化页；关 = 逐卡展开）；运行回合与 card.running 同源
  // （2026-12-13 裁决：含用户批准卡的组保持展开到回合结束——判据要知道回合是否在跑）
  const flowRows = useMemo(() => groupToolRuns(windowed, { enabled: groupTools, activeTurnId: activeTurnId ?? (sendInFlight ? optimisticRunningTurn(events) : undefined), runOf: (turnId) => runTurns.get(turnId) }), [windowed, groupTools, activeTurnId, sendInFlight, events, runTurns])
  // CR-2（R1 / R5 / R6）：Run 进度的实时值与快照时刻——段头 / 状态面板共用（时长按秒表 tick 续走；
  // 空闲无 progress = null，段头退回链上末检查点）
  const runProgressLive = useMemo(() => ({ progress: runtime?.progress ?? null, ts: runtime?.ts ?? null }), [runtime])
  const runProgress = runProgressLive.progress
  const runPct = runProgress ? budgetPct(runProgress.budget) : null
  const runActivity = runProgress ? activityView(runProgress.activity, nowTick) : null
  // 0.25.0（ZS-8）：新内容分隔线 + 未读计数（与阅读位同源——脱钉锚点之后即新内容；贴底 = 无未读）
  const dividerIndex = follow.pinned || follow.anchorSeq === null ? -1 : newContentIndex(flowRows, follow.anchorSeq)
  const unread = unreadCount(flowRows, follow)
  // S5（D-S5-1）：最近的池降级/耗尽事件 → 顶部横幅（fail-visible，禁静默换模型）
  const lastRouting = routing.at(-1) ?? null
  const showRoutingBanner = lastRouting != null && (lastRouting.reason === 'fallback' || lastRouting.reason === 'exhausted')
  // S5（D-S5-4）：模型菜单数据面 = 内置元数据表 + 池端点，搜索过滤
  // K5-D-R2：端点模型进菜单（「自定义端点」组——K5-F 起为模型列表，一 URL 多模型；选中即带窗口声明，sessionWindow 武装 token 阈值）
  const endpointOptions: ModelOption[] = (endpointMeta?.models ?? []).map((m) => ({ id: m.id, group: '自定义端点', contextWindow: m.contextWindow, thinking: null }))
  const builtinOptions: ModelOption[] = Object.entries(meta).map(([id, m]) => ({
    id,
    group: '内置模型',
    contextWindow: m.contextWindow,
    thinking: m.thinking,
  }))
  const poolOptions: ModelOption[] = poolMembers.map((m) => ({ id: m.model, group: `池端点 ${m.id}`, contextWindow: null, thinking: null }))
  const seenModels = new Set<string>()
  const allOptions = [...endpointOptions, ...poolOptions, ...builtinOptions].filter((o) => {
    if (seenModels.has(o.id)) return false
    seenModels.add(o.id)
    return modelSearch.trim() ? o.id.toLowerCase().includes(modelSearch.trim().toLowerCase()) : true
  })
  // K5-D-R1：★ 默认有效性判定——不在当前选项（端点/池/内置）的旧默认（如换端点/删池后的遗留）
  // 不再自动应用（此前 S5 测试遗留的 defaultModel 会覆盖端点锚点模型成乱值）
  const defaultModelValid = defaultModel !== null && allOptions.some((o) => o.id === defaultModel)
  const groups = [...new Set(allOptions.map((o) => o.group))]
  const lastUsed = (usage?.lastInput ?? 0) + (usage?.lastOutput ?? 0)
  const pct = contextWindow ? Math.min(100, (lastUsed / contextWindow) * 100) : null
  const pctColor = pct == null ? 'var(--accent, #5e6ad2)' : pct > 92 ? 'var(--danger, #d24949)' : pct > 78 ? 'var(--warn, #b97d10)' : 'var(--accent, #5e6ad2)'
  // S6（D-S6-6）：待执行队列（user 事件无对应 turnEnd = 引导排队中）→ 提示条显隐 + ctx-pop 记忆注入行数据
  const pendingCount = items.filter((it) => it.kind === 'msg' && it.role === 'user' && it.pending).length
  const lastInjectionEvent = [...events].reverse().find((e) => e.kind === 'system' && (e.meta as Record<string, unknown> | null)?.['injection'] === 'memory')
  // T-MP：个性化指令注入行（ctx-pop「风格指令」——实时跟随，设置变更/压缩重注即新事件）
  const lastPersonaEvent = [...events].reverse().find((e) => e.kind === 'system' && (e.meta as Record<string, unknown> | null)?.['injection'] === 'persona')
  // WB-2：长期记忆注入行（ctx-pop「长期记忆」——跨工作区常驻，同款实时跟随语义）
  const lastUserProfileEvent = [...events].reverse().find((e) => e.kind === 'system' && (e.meta as Record<string, unknown> | null)?.['injection'] === 'user-profile')
  // T-24：能力引用态（chips + cap-menu ✓ 数据源）+ 最近注入行（ctx-pop D-C3 行位真值）
  const activeRefs = activeCapabilityRefs(events)
  // RW-2：wiki 页面引用态（@菜单 ✓ + RepoWikiView 引用钮数据源）
  const activeWikiRefs = activeWikiPageRefs(events)
  const lastCapInjection = [...events]
    .reverse()
    .find((e) => e.kind === 'system' && (e.meta as Record<string, unknown> | null)?.['injection'] === 'capability' && (e.meta as Record<string, unknown>)['op'] === 'inject')
  const capsById = new Map(caps.map((c) => [c.id, c]))
  const filteredCaps = caps.filter((c) => (capSearch.trim() ? (c.name + c.id + (c.tags ?? []).join(' ')).toLowerCase().includes(capSearch.trim().toLowerCase()) : true))
  // RW-2：wiki 页面段过滤（与能力条目同搜索词——@query 共用）
  const filteredWikiPages = wikiPages.filter((p) => (capSearch.trim() ? (p.title + p.id).toLowerCase().includes(capSearch.trim().toLowerCase()) : true))
  // 0.34.0 P1-7：Queue dock 宿主队列条目（按 runtime.queue 序；文本取对应 user 事件）
  const queuedEntries = queuedEntriesOf(events, runtime)
  // 0.34.0 P1-7：@ 会话引用候选（当前工作区会话，按 capSearch 过滤，最多 8 条）
  const mentionSessions = selected
    ? (sessionsByWs[selected.id] ?? [])
        .filter((s) => !s.parentSessionId && s.sessionId !== openId)
        .filter((s) => (capSearch.trim() ? (s.title + ' ' + s.sessionId).toLowerCase().includes(capSearch.trim().toLowerCase()) : true))
        .slice(0, 8)
    : []
  // T-25：附件态（chips + ctx 行数据源）+ 登记/撤销/选择器
  const attachments = activeAttachments(events)
  const attachFulltextInjected = events
    .filter((e) => e.kind === 'system' && (e.meta as Record<string, unknown> | null)?.['injection'] === 'attachment')
    .reduce((s, e) => s + Number((e.meta as Record<string, unknown>)['chars'] ?? 0), 0)
  const attachPathRefCount = attachments.filter((a) => a.mode === 'path-ref').length
  // K2（1.16 子 Agent）：ctx-pop 汇总行数据（活跃 = 任务行同口径：spawn 后未 join / kill / exit；累计 = 链上 spawn 事件数——链即真值）
  // 0.32.0 翻案⑧（S0）：此前只把 join / kill 算收口，漏了 0.21.1 起的 subagent/exit——子代理自然收口后「活跃 N」不回落
  const subagentSpawns = events.filter((e) => e.kind === 'system' && (e.payload as Record<string, unknown> | null)?.['type'] === 'subagent/spawn')
  const subagentActive = subagentActiveOf(events)
  // T-FV-2：任务进程条行数据——统一派生（task-rows.ts：subagent/* + bash/* 合并，链即真值）
  const taskRows = taskRowsFrom(events)
  const activeTaskCount = taskRows.filter((r) => r.state === 'active').length
  // 秒表数据源（批 C / S-06）：回合起点 = 运行时快照 activeSince（宿主在回合开始时登记）——
  // 此前取「最后一条 user 事件」的 ts：排队消息一到就把当前回合计时换成排队消息的时间
  // CR-2：两轮之间（续轮排队 / 退避等待）面板不收起——busy 短暂为假，但 Run 仍在进行（progress 在）
  // 0.28（2026-12-20 用户令）：auto 策略缺省收起——不再随忙态自动展开（always 仍恒开：两轮之间不收起）
  const taskPanelExpanded = taskPanelExpandedOf(taskPanelPolicy, taskPanelOpen)

  // 秒表/倒计时统一 ticker（展示口径；真值在内核）——R-K2-1 队列态 + T-FV-2 任务秒表/回合用时
  useEffect(() => {
    if (pendings.length === 0 && !busy && activeTaskCount === 0) return
    setNowTick(Date.now())
    const t = setInterval(() => setNowTick(Date.now()), 500)
    return () => clearInterval(t)
  }, [pendings.length, busy, activeTaskCount])

  // ── 0.26.0 批 C（C3 / C4 / C5 + ZS-10）：查找 / 问题地图 / 斜杠命令 / 全局快捷键 ──
  /** C3：查找域 = 全量事件（不只渲染窗口）：user / assistant 文本 + 工具参数与结果 */
  const findHits: SearchHit[] = useMemo(
    () => (findOpen && openId ? searchChatItems(items, findQuery) : []),
    [findOpen, openId, items, findQuery],
  )
  /** C4：问题地图 = 各 user 消息摘要（纯派生；已撤回的排队消息不算「问」） */
  const questionMap: QuestionEntry[] = useMemo(() => (openId ? questionMapOf(items) : []), [openId, items])
  /** C5：斜杠命令——输入以 `/` 开头且无空格才武装（句中 / 是正文） */
  const slashQ = slashQuery(input)
  const slashCmds: SlashCommand[] = slashQ === null ? [] : filterSlashCommands(slashQ)
  const slashOpen = openId !== null && slashQ !== null && slashCmds.length > 0
  /** 0.26.0 批 D（P3）：`/compact` 前置判定（与内核 planCompaction 同口径）——不可压缩时菜单置灰并说明原因 */
  const compactAvail = useMemo(() => compactAvailability(events), [events])

  /**
   * C3 / C4：定位到链上 seq——先扩窗口到目标（keepTurnsForSeq），再按 data-seq 锚点滚动 + 闪一下。
   * 唯一锚点 = seq（禁按渲染下标定位——方案 §13 风险 5）。分组内的卡经 FocusSeqContext 自动展开。
   */
  const jumpToSeq = (seq: number): void => {
    const need = keepTurnsForSeq(items, seq)
    if (need === null) {
      setStatus(`链上找不到 seq ${seq}——该行不在当前会话链里（审计页可查全量事件）`)
      return
    }
    setWindowTurns((n) => Math.max(n, need))
    setFocus({ seq, nonce: Date.now() })
    // 定位即离开链头：脱钉（锚 = 此刻链头，其后新内容算未读）
    const next = followOnScroll(followRef.current, false, events.at(-1)?.seq ?? null)
    if (next !== followRef.current) setFollow(next)
    let tries = 0
    const locate = (): void => {
      const el = document.querySelector<HTMLElement>(`.chat-scroll [data-seq="${seq}"]`)
      if (el) {
        el.scrollIntoView({ block: 'center' })
        el.setAttribute('data-flash', '1')
        window.setTimeout(() => el.removeAttribute('data-flash'), 1600)
        return
      }
      if (tries++ < 30) window.requestAnimationFrame(locate)
      else setStatus(`已扩窗到 seq ${seq}，但该行未渲染（可能是已折叠 / 叙事行——审计页可查）`)
    }
    window.requestAnimationFrame(locate)
  }
  const stepFind = (dir: -1 | 1): void => {
    if (findHits.length === 0) return
    const next = (findIdx + dir + findHits.length) % findHits.length
    setFindIdx(next)
    jumpToSeq(findHits[next]!.seq)
  }

  /** C5：斜杠命令执行——六项全映射既有动作，零新语义；0.26.0 批 D（P3）：每条命令立即给出归属回执（清旧状态，禁陈旧文案滞留） */
  const runSlash = (c: SlashCommand): void => {
    setComposerText('')
    setError(null)
    setStatus(null)
    switch (c.id) {
      case 'compact':
        void compactSession()
        break
      case 'fork':
        void forkSession()
        break
      case 'model':
        setShowCtx(false)
        setShowPolicy(false)
        setShowModelMenu(true)
        setStatus('已打开模型菜单——选择即写入 model/set（Esc 取消，不改动）')
        break
      case 'policy':
        setShowCtx(false)
        setShowModelMenu(false)
        setShowPolicy(true)
        setStatus('已打开授权策略菜单——选择即写入 session/policy（Esc 取消，不改动）')
        break
      case 'export':
        void exportAudit()
        break
      case 'new':
        if (selected) void newSession(selected)
        break
    }
  }

  /** ZS-10：Esc 先关弹层（有弹层先关弹层）——返回 true = 这次 Esc 已被消费，不再停回合 */
  const closePopovers = (): boolean => {
    if (slashOpen) {
      setComposerText('')
      return true
    }
    if (findOpen) {
      setFindOpen(false)
      return true
    }
    if (showSwitcher) {
      setShowSwitcher(false)
      return true
    }
    if (showQMap) {
      setShowQMap(false)
      return true
    }
    if (showCapMenu) {
      closeCapMenu()
      return true
    }
    if (showModelMenu) {
      setShowModelMenu(false)
      return true
    }
    if (showPolicy) {
      setShowPolicy(false)
      return true
    }
    if (showCtx) {
      setShowCtx(false)
      return true
    }
    return false
  }
  /** ZS-10：Ctrl+↑ / Ctrl+↓ 在当前工作区会话列表里上 / 下一条（不循环）。
   *  批 D：步进序 = 侧栏可见序（置顶优先 + 排序偏好，不含子链 / 归档区；搜索串是临时过滤，步进不按它收窄） */
  const stepSession = (dir: -1 | 1): void => {
    if (!selected || sessions.length === 0) return
    const visible = sessionSort === 'manual'
      ? sortSessionsMode(sessions.filter((s) => !s.parentSessionId && s.archived !== true), 'manual', manualOrders[selected.id] ?? [])
      : topLevelSessions(sessions, { query: '', sort: sessionSort })
    const i = visible.findIndex((s) => s.sessionId === openId)
    const target = i < 0 ? (dir > 0 ? visible[0] : visible.at(-1)) : visible[i + dir]
    if (!target) return
    void openSessionById(selected, target.sessionId)
  }

  // ZS-10：全局 keydown——六组最小集；输入框内冲突键除外（allowedInEditable）
  const onGlobalKey = (e: KeyboardEvent): void => {
    if (e.defaultPrevented) return // 输入框已消费（IME / 历史 / 斜杠 / 改键捕获）
    const action = matchAction(bindings, e)
    if (!action) return
    const t = e.target as HTMLElement | null
    const editable = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)
    if (editable && !allowedInEditable(action)) return
      e.preventDefault()
      switch (action) {
        case 'newSession':
          if (selected) void newSession(selected)
          break
        case 'sessionSwitch':
          setShowSwitcher((v) => !v)
          setSwitcherQuery('')
          break
        case 'findInSession':
          if (!openId) return
          setFindOpen(true)
          break
        case 'stopTurn':
          if (closePopovers()) return
          void stop()
          break
        case 'steerSend':
          // 忙时引导发出 = 入队并继续（不经确认条——Ctrl+Enter 本身就是显式意图）
          void send({ resumeQueue: true })
          break
        case 'prevSession':
          stepSession(-1)
          break
        case 'nextSession':
          stepSession(1)
          break
      }
  }
  // 监听只挂一次、动作面走 ref 取最新闭包：stop / send 读 busy / input / 排队队列这类逐键变化的状态，
  // 靠 deps 重挂会读到旧闭包（Esc 停回合按旧 busy 判、Ctrl+Enter 按旧 input 发空）
  const globalKeyRef = useRef(onGlobalKey)
  globalKeyRef.current = onGlobalKey
  useEffect(() => {
    const listener = (e: KeyboardEvent): void => globalKeyRef.current(e)
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [])

  // ── 0.25.0（ZS-8）：贴底跟随 ──
  /** 滚动即对账贴底态：到底 = 重新贴底；离底 = 脱钉，锚点 = 此刻的链头（其后的行 = 新内容） */
  const onChatScroll = (): void => {
    const el = scrollRef.current
    if (!el) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_BOTTOM_PX
    const next = followOnScroll(followRef.current, atBottom, events.at(-1)?.seq ?? null)
    if (next !== followRef.current) setFollow(next)
  }
  const jumpToLatest = (): void => {
    const el = scrollRef.current
    if (el) el.scrollTo({ top: el.scrollHeight })
    setFollow(followInitialState())
  }
  /** 「显示更早」向上补页（窗口 +K 回合；视口内容不动——见下方滚动位补偿） */
  const loadEarlier = (): void => {
    const el = scrollRef.current
    if (el) prevHeightRef.current = el.scrollHeight
    setWindowTurns((n) => n + CHAT_WINDOW_TURNS)
  }
  // 自动滚底以贴底态为闸——上翻读历史时新内容不再拽走视口（回到底部悬浮钮给回去的路）
  useLayoutEffect(() => {
    if (!followRef.current.pinned) return
    const el = scrollRef.current
    if (el) el.scrollTo({ top: el.scrollHeight })
  }, [flowRows, stream])
  // 脱钉后内容不足一屏（切到短会话 / 收起分组）= 无滚动余地、scroll 事件不再触发——行变化时复核一次
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && !followRef.current.pinned && el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_BOTTOM_PX) setFollow({ pinned: true, anchorSeq: null })
  }, [flowRows, setFollow])
  // 恢复到未读位：分隔线滚到视口上沿（首帧绘制前——不闪链头）
  useLayoutEffect(() => {
    if (!scrollToDividerRef.current) return
    scrollToDividerRef.current = false
    const el = scrollRef.current
    const divider = el?.querySelector<HTMLElement>('[data-testid="new-content-divider"]') ?? null
    if (!el || !divider) return
    el.scrollTop += divider.getBoundingClientRect().top - el.getBoundingClientRect().top
    // 未读内容不足一屏（终验高频采样抓出）：分隔线贴到上沿即已在底部——新内容全在屏上。滚动对账要到下一帧的
    // scroll 事件才把它改回贴底，「未读」标记（悬浮钮 + 分隔线）会先出一帧再撤；这里同一布局帧内按同一阈值对账
    const next = followOnScroll(followRef.current, el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_BOTTOM_PX, events.at(-1)?.seq ?? null)
    if (next !== followRef.current) setFollow(next)
  }, [flowRows])
  // 向上补页的滚动位补偿（容器关掉浏览器 scroll anchoring——补偿只此一处，不叠加）。
  // 须排在贴底滚底之后：贴底态补页后仍跟链头
  useLayoutEffect(() => {
    const el = scrollRef.current
    const prevStart = prevWindowStartRef.current
    prevWindowStartRef.current = windowStart
    if (el) {
      if (!followRef.current.pinned && windowStart < prevStart && prevHeightRef.current > 0) el.scrollTop += el.scrollHeight - prevHeightRef.current
      prevHeightRef.current = el.scrollHeight
    }
  }, [windowStart, flowRows])

  /** T-FV-2：bash 输出行单开态（拉取即读——tail 已在宿主过 redact） */
  const toggleBashOut = async (taskId: string): Promise<void> => {
    if (bashOutFor === taskId) {
      setBashOutFor(null)
      setBashOutData(null)
      return
    }
    if (!selected || !openId) return
    setBashOutFor(taskId)
    setBashOutData(null)
    try {
      setBashOutData(await window.car.bashOutput(selected.id, openId, taskId))
    } catch (e) {
      fail(e)
    }
  }
  const attachFiles = async (): Promise<void> => {
    if (!selected || !openId) return
    try {
      const paths = await window.car.attachmentPick()
      if (!paths?.length) return
      // 0.34.0 P1-7：进附件队列（并发 2 + 进度；发送等 queue 清空）
      enqueueAttachPaths(paths)
    } catch (e) {
      fail(e)
    }
  }
  const detachFile = async (path: string): Promise<void> => {
    if (!selected || !openId) return
    try {
      await window.car.attachmentRemove(selected.id, openId, path)
      setStatus(`附件已撤销（file/attach-remove 补偿事件落链）`)
    } catch (e) {
      fail(e)
    }
  }

  /** T-FV：打开文件查看器（相对路径按工作区 root 词法解析——与宿主 fsReadTool 同口径） */
  const openFileViewer = (rawPath: string, source: 'produced' | 'attach'): void => {
    if (!selected || !openId) return
    // 0.30.0 批 E（ZS-16）：产出文件带最近一次成功变更锚——查看器出「变更」页签
    const last = [...fileChanges].reverse().find((c) => c.key === pathKey(rawPath))
    setViewer({ workspaceId: selected.id, sessionId: openId, path: resolveViewerPath(selected.path, rawPath), source, ...(last ? { change: { seq: last.seq } } : {}) })
  }

  /** 0.30.0 批 E（ZS-16）：打开某次变更的 diff（查看器落在「变更」页签——行级 diff + 安全还原） */
  const openDiff = (seq: number): void => {
    if (!selected || !openId) return
    const ch = fileChanges.find((c) => c.seq === seq)
    if (!ch) return
    setViewer({ workspaceId: selected.id, sessionId: openId, path: resolveViewerPath(selected.path, ch.path), source: 'produced', change: { seq }, openDiffTab: true })
  }

  /** 批 E 还原成功：file/restore 叙事经会话事件推送入链（投影自动更新）；这里只给状态条回执 */
  const onFileRestored = (): void => {
    setStatus('已还原到该次变更之前（file/restore 叙事落链 · 还原前的当前内容已先备份）')
  }

  /** 0.28：在右侧产出区打开 / 激活一个文件块（相对路径按工作区 root 词法解析——与查看器同口径） */
  const openProduced = (rawPath: string): void => {
    if (!selected || !openId) return
    const p = resolveViewerPath(selected.path, rawPath)
    setProducedBlocks((prev) => (prev.includes(p) ? prev : [...prev, p]))
    setProducedActive(p)
    setProducedOpen(true)
  }

  // ── 0.25.0（ZS-5）：授权卡 ↔ 工具卡互锚数据 + 聊天流动作面 ──
  /** 在途授权 callId → requestId。内容不变即保引用（运行时快照每次都是新数组——空变更不打散工具卡 memo） */
  const pendingAuthzRef = useRef<ReadonlyMap<string, string>>(new Map())
  const pendingAuthz = useMemo(() => {
    const prev = pendingAuthzRef.current
    const next = new Map<string, string>()
    for (const p of pendings) if (p.callId !== undefined) next.set(p.callId, p.requestId)
    if (prev.size === next.size) {
      let same = true
      for (const [k, v] of next) {
        if (prev.get(k) !== v) {
          same = false
          break
        }
      }
      if (same) return prev
    }
    pendingAuthzRef.current = next
    return next
  }, [pendings])
  /** 本流里有的工具卡 callId（子 Agent 子链上的调用在父流没有卡——授权卡不给定位钮，免得点了落空） */
  const toolCardCallIds = useMemo(() => {
    const s = new Set<string>()
    for (const it of items) if (it.kind === 'tool') s.add(it.card.callId)
    return s
  }, [items])
  /** 复制到剪贴板——false = 不可用（调用方显式呈现，禁静默） */
  const copyText = async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  }
  /** 定位到消息流里的某一行：滚到可见 + 闪一下（纯展示态）；不在渲染窗口内 = 明说 */
  const flashRow = (selector: string): void => {
    const el = document.querySelector<HTMLElement>(selector)
    if (!el) {
      setStatus('消息流里没有对应行（不在最近 20 回合的渲染窗口内，或该调用在子 Agent 子链上——审计页可查）')
      return
    }
    el.scrollIntoView({ block: 'center' })
    el.setAttribute('data-flash', '1')
    window.setTimeout(() => el.removeAttribute('data-flash'), 1600)
  }
  const toolCardSelector = (callId: string): string => `[data-testid="tool-card-${CSS.escape(callId)}"]`
  const authzCardSelector = (requestId: string): string => `[data-testid="authz-card"][data-request-id="${CSS.escape(requestId)}"]`
  // ── 0.34.0 P1-8 / P1-9 动作实现：反馈 / 选区引用 / 计划审阅 / 导出 ──
  const turnUsageMap = useMemo(() => turnUsageOf(events), [events])
  const submitMessageFeedback = (seq: number, vote: FeedbackVote | null, note?: string): void => {
    if (!selected || !openId) return
    writeFeedback(kvStore(), selected.id, openId, seq, vote, note)
    setStatus(vote === 'up' ? '已记录赞（端侧，不进模型上下文）' : vote === 'down' ? '已记录踩（端侧，不进模型上下文）' : '已取消消息反馈')
  }
  const readMessageFeedback = (seq: number) => (selected && openId ? readFeedback(kvStore(), selected.id, openId, seq) : null)
  const quoteToComposer = (text: string): void => {
    const v = text.trim()
    if (!v) return
    const ref = makeRef('quote', v)
    const next = addComposerRef(composerRefsRef.current, ref)
    composerRefsRef.current = next
    setComposerRefs(next)
    setStatus('已加入引用胶囊——发送时随正文带上（原文不改写）')
    composerRef.current?.focus()
  }
  // CW-1：文件面板「在对话中引用」——写入 file/dir 引用胶囊并聚焦输入框（不落链，发送时按既有规则拼入）
  const referenceToComposer = (rel: string, kind: 'file' | 'dir'): void => {
    const ref = makeRef(kind, rel)
    const next = addComposerRef(composerRefsRef.current, ref)
    composerRefsRef.current = next
    setComposerRefs(next)
    setStatus('已加入引用胶囊——发送时随正文带上')
    composerRef.current?.focus()
  }
  // CW-1：文件面板「打开预览」——开 file:* tab（FileViewer 走既有 file:preview 落链门）
  const openFilePreview = (rel: string): void => {
    if (!selected || !openId) return
    setViewer({ workspaceId: selected.id, sessionId: openId, path: resolveViewerPath(selected.path, rel), source: 'attach' })
  }
  const currentSessionTitle = (): string => {
    if (!selected || !openId) return '会话'
    return (sessionsByWs[selected.id] ?? []).find((s) => s.sessionId === openId)?.title ?? '会话'
  }
  const copySessionMarkdown = async (): Promise<void> => {
    if (!selected || !openId) return
    const md = buildSessionMarkdown(currentSessionTitle(), events)
    try {
      await navigator.clipboard.writeText(md)
      setStatus(`已复制会话 Markdown 正文（${currentSessionTitle()}）`)
    } catch {
      setStatus('复制失败——剪贴板不可用（可改用下载 Markdown）')
    }
  }
  const downloadSessionMarkdown = (): void => {
    if (!selected || !openId) return
    try {
      const md = buildSessionMarkdown(currentSessionTitle(), events)
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = exportFileName(currentSessionTitle())
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      setStatus(`已下载 Markdown：${exportFileName(currentSessionTitle())}`)
    } catch (e) {
      fail(e)
    }
  }
  const downloadSessionZip = (): void => {
    if (!selected || !openId) return
    try {
      const zip = buildSessionZip(currentSessionTitle(), events)
      const blob = new Blob([zip.buffer as ArrayBuffer], { type: 'application/zip' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = exportFileName(currentSessionTitle(), 'zip')
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      setStatus(`已下载会话 ZIP：${exportFileName(currentSessionTitle(), 'zip')}`)
    } catch (e) {
      fail(e)
    }
  }
  const approvePlan = async (): Promise<void> => {
    if (!planDocRef.current || !selected || !openId || busy) return
    setPlanDoc({ ...planDocRef.current, status: 'approved', updatedAt: Date.now() })
    setStatus('计划已批准——发送执行回合')
    await sendText(PLAN_APPROVE_TEXT)
  }
  const revisePlan = async (note: string): Promise<void> => {
    if (!selected || !openId || busy) return
    planArmedRef.current = { wsId: selected.id, sid: openId, afterSeq: events.reduce((m, e) => Math.max(m, e.seq), 0) }
    setStatus('已发送修改意见——等待模型重新出计划')
    await sendText(`计划修改意见：${note}\n请按修改意见重新输出完整执行计划（仍为计划模式，不要直接执行）。`)
  }
  const dismissPlan = (): void => {
    if (!planDocRef.current) return
    setPlanDoc({ ...planDocRef.current, status: 'dismissed', updatedAt: Date.now() })
    setStatus('已放弃当前计划——打开 Plan 开关可重新出计划')
  }
  // ── 0.34.0 P2-10：外壳交互（侧栏折叠 / 拖拽调宽 / 抽屉 / 右栏拖拽调宽）──
  const toggleSidebar = (): void => {
    const cur = shellRef.current
    if (cur.mode === 'wide') {
      const next = !sidebarCollapsed
      setSidebarCollapsed(next)
      writeSidebarCollapsed(kvStore(), next)
      setStatus(next ? '已收起侧栏（56px 图标轨道）' : `已展开侧栏（${sidebarWidthRef.current}px）`)
      return
    }
    if (cur.mode === 'compact' && dockVisible) {
      setStatus('右栏打开时侧栏自动收起为图标轨道（关闭右栏后可展开）')
      return
    }
    setSidebarOpen((v) => !v)
  }
  const startSidebarResize = (e: ReactMouseEvent<HTMLDivElement>): void => {
    if (e.button !== 0 || shellRef.current.sidebarRail) return
    e.preventDefault()
    const startX = e.clientX
    const startW = sidebarWidthRef.current
    const onMove = (ev: MouseEvent): void => {
      const next = clampSidebarWidth(startW + (ev.clientX - startX))
      sidebarWidthRef.current = next
      setSidebarWidth(next)
    }
    const onUp = (): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      writeSidebarWidth(kvStore(), sidebarWidthRef.current)
      setStatus(`侧栏宽度：${sidebarWidthRef.current}px（已保存）`)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }
  const resetSidebarWidth = (): void => {
    sidebarWidthRef.current = SIDEBAR_DEFAULT_WIDTH
    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH)
    writeSidebarWidth(kvStore(), SIDEBAR_DEFAULT_WIDTH)
    setStatus(`侧栏宽度已复位：${SIDEBAR_DEFAULT_WIDTH}px`)
  }
  const startDockResize = (e: ReactMouseEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    const cur = shellRef.current
    if (cur.dockMode !== 'push' || !dockVisible) return
    e.preventDefault()
    const startX = e.clientX
    const startW = cur.dockWidthPx
    const viewportWidth = viewportW
    const sbWidth = sidebarWidthRef.current
    const collapsed = sidebarCollapsed
    const open = sidebarOpen
    const onMove = (ev: MouseEvent): void => {
      const raw = Math.max(60, startW - (ev.clientX - startX))
      const next = computeShellLayout({
        viewportWidth,
        sidebarWidth: sbWidth,
        sidebarCollapsed: collapsed,
        sidebarOpen: open,
        dockVisible: true,
        dockPreferredWidth: raw,
        dockFullscreen: false,
      })
      dockPreferredWidthRef.current = next.dockWidthPx
      setDockPreferredWidth(next.dockWidthPx)
    }
    const onUp = (): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      const w = dockPreferredWidthRef.current
      if (w !== null) {
        writeDockWidth(kvStore(), w)
        setStatus(`右栏宽度：${w}px（已保存，全局一份）`)
      }
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }
  // ── 0.34.0 P2-11：会话头扩展 action 分发（注册表自带 onClick 优先；内置 copy-session-id 由宿主兜底）──
  const runHeaderAction = (id: string): void => {
    const def = getHeaderAction(id)
    if (def?.onClick) {
      try {
        def.onClick()
      } catch (e) {
        fail(e)
      }
      return
    }
    if (id === 'copy-session-id') {
      if (!openId) {
        setStatus('当前没有打开的会话——无可复制 ID')
        return
      }
      const sid = openId
      const okMsg = `已复制会话 ID：${sid}`
      const failMsg = `复制失败——剪贴板不可用（会话 ID：${sid}）`
      try {
        const clip = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
        if (clip && typeof clip.writeText === 'function') {
          void clip.writeText(sid).then(
            () => setStatus(okMsg),
            () => setStatus(failMsg),
          )
        } else {
          setStatus(failMsg)
        }
      } catch {
        setStatus(failMsg)
      }
      return
    }
    setStatus(`扩展 action：${id}`)
  }
  // VB 批人工三键（验收挂起行）：【重试验收】/【按现状收口】——语义全在宿主（重跑验收器 / 另落 overridden 收口），
  // 渲染层只传挂起 Run 的 runId；状态不符（已通过 / 已收口 / 验收在途）由宿主 fail-visible 报错
  const acceptanceAction = async (runId: string, op: 'retry' | 'override'): Promise<void> => {
    const cur = openRef.current
    if (!cur) return
    try {
      if (op === 'retry') await window.car.acceptanceRetry(cur.wsId, cur.sessionId, runId)
      else await window.car.acceptanceOverride(cur.wsId, cur.sessionId, runId)
    } catch (err) {
      setStatus(`验收操作失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }
  // 动作面：对象恒定，实现经 ref 取最新闭包——行组件按引用 memo 的前提
  const actionsRef = useRef<ChatStreamActions>(null as unknown as ChatStreamActions)
  actionsRef.current = {
    forkSession: (seq) => void forkSession(seq),
    rephrase: (seq, text) => void rephrase(seq, text),
    retractQueued: (turnId) => void retractQueued(turnId),
    editQueued: (turnId, text) => void editQueued(turnId, text),
    sendText: (text) => void sendText(text),
    retryFailedTurn: (src) => void retryFailedTurn(src),
    copyCause: (text) => void copyCause(text),
    copyText,
    openFileViewer: (rawPath) => openFileViewer(rawPath, 'produced'),
    openProduced,
    openDiff: (seq) => openDiff(seq),
    openSubagentChain: (subagentId) => {
      setAuditFocus(subagentId)
      setView('audit')
    },
    openAudit: () => {
      if (openId) setAuditFocus(openId)
      setView('audit')
    },
    jumpToAuthz: (requestId) => flashRow(authzCardSelector(requestId)),
    // CR-3（R9）止损动作条：【继续执行】= 发一条固定短消息开新 Run（预算从这条消息起重新计算；队列若处暂停态一并解除）
    continueRun: () => void sendText(CONTINUE_RUN_PROMPT, undefined, { resumeQueue: true }),
    // 【调整预算】= 去设置页的连续执行一节
    openContinuationSettings: () => setView('settings'),
    // VB 批人工三键（验收挂起行）：【重试验收】/【按现状收口】走宿主（以挂起 Run 的 runId 定位）；
    // 【继续执行（带差距）】= 带着验收意见的固定短消息开新 Run（与手打消息同形态，预算重新计算）
    acceptanceRetry: (runId: string) => void acceptanceAction(runId, 'retry'),
    acceptanceOverride: (runId: string) => void acceptanceAction(runId, 'override'),
    continueWithGaps: () => void sendText(CONTINUE_WITH_GAPS_PROMPT, undefined, { resumeQueue: true }),
    sessionKey: selected && openId ? `${selected.id}::${openId}` : undefined,
    feedback: submitMessageFeedback,
    readFeedback: readMessageFeedback,
    quote: quoteToComposer,
    turnUsage: turnUsageMap,
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 转发面：实现恒经 actionsRef 取最新闭包
  const streamActions = useMemo<ChatStreamActions>(() => {
    const a: ChatStreamActions = {
      forkSession: (seq) => actionsRef.current.forkSession(seq),
      rephrase: (seq, text) => actionsRef.current.rephrase(seq, text),
      retractQueued: (turnId) => actionsRef.current.retractQueued(turnId),
      editQueued: (turnId, text) => actionsRef.current.editQueued(turnId, text),
      sendText: (text) => actionsRef.current.sendText(text),
      retryFailedTurn: (src) => actionsRef.current.retryFailedTurn(src),
      copyCause: (text) => actionsRef.current.copyCause(text),
      copyText: (text) => actionsRef.current.copyText(text),
      openFileViewer: (rawPath) => actionsRef.current.openFileViewer(rawPath),
      openProduced: (rawPath) => actionsRef.current.openProduced(rawPath),
      openDiff: (seq) => actionsRef.current.openDiff(seq),
      openSubagentChain: (subagentId) => actionsRef.current.openSubagentChain(subagentId),
      openAudit: () => actionsRef.current.openAudit(),
      jumpToAuthz: (requestId) => actionsRef.current.jumpToAuthz(requestId),
      continueRun: () => actionsRef.current.continueRun(),
      openContinuationSettings: () => actionsRef.current.openContinuationSettings(),
      acceptanceRetry: (runId) => actionsRef.current.acceptanceRetry(runId),
      acceptanceOverride: (runId) => actionsRef.current.acceptanceOverride(runId),
      continueWithGaps: () => actionsRef.current.continueWithGaps(),
      feedback: (seq, vote, note) => actionsRef.current.feedback?.(seq, vote, note),
      readFeedback: (seq) => actionsRef.current.readFeedback?.(seq) ?? null,
      quote: (text) => actionsRef.current.quote?.(text),
    }
    // 数值面（会话键 / 回合用量）走 getter——恒稳对象也能读到最新闭包值
    Object.defineProperty(a, 'sessionKey', { enumerable: true, get: () => actionsRef.current.sessionKey })
    Object.defineProperty(a, 'turnUsage', { enumerable: true, get: () => actionsRef.current.turnUsage })
    return a
  }, [])
  const toggleRef = async (refId: string): Promise<void> => {
    if (!selected || !openId) return
    try {
      if (activeRefs.includes(refId)) await window.car.capabilityRefRemove(selected.id, openId, refId)
      else await window.car.capabilityRefAdd(selected.id, openId, refId)
    } catch (e) {
      fail(e)
    }
  }

  // ── @提及引用（T-24 增强）：输入尾 @query 触发引用菜单——与 ◆ 菜单同源数据面/同落链语义 ──
  // 触发 = 输入以 @query 结尾（首尾打字主流形态；句中 @ 不触发，走 ◆ 菜单）；关闭即剥离触发串
  // （@ 为交互触发器非消息内容）；选中 = 引用落链 + 剥离；@态 Enter = 收菜单不发送。
  const onInputChange = (v: string): void => {
    setInput(v)
    // 0.26.0 批 C（ZS-9）：亲手打字即退历史态（↑/↓ 不再接管）
    historyRef.current = historyInitial()
    setSlashIdx(0)
    const m = MENTION_RE.exec(v)
    if (m && openId) {
      setMentionArmed(true)
      setShowCapMenu(true)
      setCapSearch(m[1])
    } else if (mentionArmed && showCapMenu) {
      setMentionArmed(false)
      setShowCapMenu(false)
      setCapSearch('')
    }
  }
  const stripMention = (): void => {
    setInput((v) => v.replace(MENTION_RE, ''))
    setMentionArmed(false)
    setCapSearch('')
  }
  const closeCapMenu = (): void => {
    setShowCapMenu(false)
    if (mentionArmed) stripMention()
    else setCapSearch('')
  }
  const pickCap = (id: string): void => {
    void toggleRef(id)
    setShowCapMenu(false)
    if (mentionArmed) stripMention()
    else setCapSearch('')
  }

  // ── RW-2：@页面引用（wiki-page 家族——选中即落链 add / 撤销落 remove 补偿，与能力引用同落链语义） ──
  const toggleWikiRef = async (pageId: string): Promise<void> => {
    if (!selected || !openId) return
    try {
      if (activeWikiRefs.includes(`wiki:${pageId}`)) await window.car.wikiPageRefRemove(selected.id, openId, pageId)
      else await window.car.wikiPageRefAdd(selected.id, openId, pageId)
    } catch (e) {
      fail(e)
    }
  }
  const pickWiki = (pageId: string): void => {
    void toggleWikiRef(pageId)
    setShowCapMenu(false)
    if (mentionArmed) stripMention()
    else setCapSearch('')
  }

  // ── 0.34.0 P1-7：@ 文件 / 目录 / 会话 → Composer 原子引用胶囊（端侧元数据；发送时拼进正文引用块） ──
  const addRefAndCloseMenu = (ref: ComposerRef): void => {
    const next = addComposerRef(composerRefsRef.current, ref)
    composerRefsRef.current = next
    setComposerRefs(next)
    setShowCapMenu(false)
    if (mentionArmed) stripMention()
    else setCapSearch('')
    setStatus(`已添加引用胶囊：${ref.label}（发送时随正文带上，可点 ✕ 移除）`)
  }
  const pickFileRef = (kind: 'file' | 'dir', path: string): void => {
    addRefAndCloseMenu(makeRef(kind, path, path))
  }
  const pickSessionRef = (s: SessionInfo): void => {
    addRefAndCloseMenu(makeRef('session', s.sessionId, s.title, s.title))
  }
  const removeComposerRefById = (id: string): void => {
    const next = removeComposerRef(composerRefsRef.current, id)
    composerRefsRef.current = next
    setComposerRefs(next)
  }

  // ── 0.26.0 批 C（ZS-9）：输入区击键 / 拖拽 / 粘贴 ──
  /** 输入框击键：Enter 发送 / Shift+Enter 换行 / IME 合成态两者皆不；斜杠菜单与输入历史优先接管 ↑↓ */
  const onComposerKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    const native = e.nativeEvent as KeyboardEvent
    const decision = enterDecision(
      { key: e.key, shiftKey: e.shiftKey, isComposing: native.isComposing, keyCode: native.keyCode },
      composingRef.current,
    )
    if (decision === 'send') {
      // steerSend 绑定（默认 Ctrl+Enter）交回全局：队列暂停时它是「入队并继续」，此处直发只会弹确认条。
      // 斜杠菜单开着时仍按 Enter 执行命令；绑定被改走则照旧按普通发送
      if (!slashOpen && matchAction(bindings, e) === 'steerSend') return
      e.preventDefault()
      if (slashOpen) {
        runSlash(slashCmds[Math.min(slashIdx, slashCmds.length - 1)]!)
        return
      }
      if (showCapMenu && mentionArmed) {
        closeCapMenu() // @ 触发态 Enter = 收菜单剥离触发串（不把 @query 发进消息）
        return
      }
      if (!input.trim()) return // 空输入 Enter 不发（不产生空 user 事件）
      void send()
      return
    }
    if (decision === 'newline') return // 默认行为 = 换行
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey
    if (slashOpen && plain && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault()
      setSlashIdx((i) => (i + (e.key === 'ArrowUp' ? -1 : 1) + slashCmds.length) % slashCmds.length)
      return
    }
    if (plain && e.key === 'ArrowUp') {
      if (historyRef.current.idx === null && !shouldArmHistory(input, historyRef.current)) return
      e.preventDefault()
      const r = historyUp(historyRef.current, userHistoryTexts(items), input)
      historyRef.current = r.state
      setInput(r.text)
      if (mentionArmed) {
        setMentionArmed(false)
        setShowCapMenu(false)
        setCapSearch('')
      }
      return
    }
    if (plain && e.key === 'ArrowDown' && historyRef.current.idx !== null) {
      e.preventDefault()
      const r = historyDown(historyRef.current, userHistoryTexts(items))
      historyRef.current = r.state
      setInput(r.text)
      return
    }
    if (e.key === 'Escape' && historyRef.current.idx !== null) {
      e.preventDefault() // 退历史态（全局 Esc 不再顺手停回合）
      historyRef.current = historyExit(historyRef.current)
    }
  }

  /** 拖拽 / 粘贴的文件 → 磁盘路径（经桥面 webUtils；取不到 = 显式列出跳过项，禁静默丢） */
  const filesFromList = (list: FileList | null): DropFile[] =>
    Array.from(list ?? []).map((f) => ({ name: f.name, path: window.car.pathForFile(f) }))

  /**
   * 0.34.0 P1-7：附件队列入口——登记排队项（queued），由队列 worker 并发 2 调用 attachmentAdd；
   * 队列清空 = 附件登记凭证齐备，发送钮在此之前禁用（禁「消息先落链、附件后到」的时序漂移）。
   */
  const enqueueAttachPaths = (paths: string[]): void => {
    if (paths.length === 0) return
    const items = paths.map((p) => ({
      id: `att-${Date.now()}-${++attachSeqRef.current}`,
      name: p.split(/[\\/]/).pop() || p,
      path: p,
      status: 'queued' as const,
    }))
    const b = attachBatchRef.current
    if (b.done >= b.total) {
      b.total = 0
      b.done = 0
      b.fulltext = 0
      b.pathRef = 0
    }
    b.total += items.length
    setAttachQueue((prev) => [...prev, ...items])
    setStatus(`附件登记排队：${items.length} 个（并发 2 · 进度见队列；登记完成后才能发送）`)
  }

  /** 0.34.0 P1-7：附件队列 worker（并发 2；成功项移除——附件芯片由 file/attach 事件派生；失败项留队显式报错可重试/移除） */
  useEffect(() => {
    if (!selected || !openId) return
    const adding = attachQueue.filter((x) => x.status === 'adding').length
    const slots = Math.max(0, 2 - adding)
    if (slots <= 0) return
    const batch = attachQueue.filter((x) => x.status === 'queued').slice(0, slots)
    if (batch.length === 0) return
    const target = { wsId: selected.id, sid: openId }
    for (const item of batch) {
      setAttachQueue((prev) => prev.map((x) => (x.id === item.id ? { ...x, status: 'adding' } : x)))
      void window.car
        .attachmentAdd(target.wsId, target.sid, [item.path])
        .then((rows) => {
          setAttachQueue((prev) => prev.filter((x) => x.id !== item.id))
          const b = attachBatchRef.current
          if (b.done >= b.total) b.total += 1 // 失败项重试成功后重新计入本批
          b.done += 1
          b.fulltext += rows.filter((r) => r.mode === 'fulltext').length
          b.pathRef += rows.filter((r) => r.mode === 'path-ref').length
          setStatus(
            `附件已登记（file/attach 落链）：${b.done}/${b.total} 个 · 全文注入 ${b.fulltext} 个 · 路径登记 ${b.pathRef} 个`,
          )
        })
        .catch((e: unknown) => {
          const msg = e instanceof Error ? e.message : String(e)
          const b = attachBatchRef.current
          if (b.done < b.total) b.done += 1
          setAttachQueue((prev) => prev.map((x) => (x.id === item.id ? { ...x, status: 'error', error: msg } : x)))
          fail(e)
        })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- worker 只随队列变化调度；selected/openId 取当前渲染闭包
  }, [attachQueue, openId, selected?.id])

  const attachDropped = async (files: DropFile[]): Promise<void> => {
    if (!selected || !openId || files.length === 0) return
    const { paths, skipped } = collectAttachPaths(files)
    const skippedNote = skipped.length > 0 ? `；已跳过 ${skipped.length} 个无磁盘路径的文件（${skipped.join('、')}）——请先另存为文件再拖入` : ''
    if (paths.length === 0) {
      setStatus(`未登记任何附件${skippedNote}`)
      return
    }
    if (skippedNote) setStatus(`部分文件已跳过${skippedNote}`)
    enqueueAttachPaths(paths)
  }

  // 弹层外点关闭（上下文用量/模型/引用/策略/问题地图/会话切换器——触发器与弹层体内标 data-pop-root 不关；
  // mousedown 捕获在 click 前，点触发器自身仍走原 toggle 语义。@提及态经 closeCapMenu 剥离触发串）
  useEffect(() => {
    if (!(showCtx || showModelMenu || showCapMenu || showPolicy || showQMap || showSwitcher)) return
    const onDocMouseDown = (e: MouseEvent): void => {
      const t = e.target as HTMLElement | null
      if (t && t.closest('[data-pop-root]')) return
      setShowCtx(false)
      setShowModelMenu(false)
      setShowPolicy(false)
      setShowQMap(false)
      setShowSwitcher(false)
      closeCapMenu()
    }
    document.addEventListener('mousedown', onDocMouseDown)
    return () => document.removeEventListener('mousedown', onDocMouseDown)
  }, [showCtx, showModelMenu, showCapMenu, showPolicy, showQMap, showSwitcher])

  /** 批 D（ZS-13）：归档总数（工作区组头的「归档 N」按钮文案——所有工作区合计） */
  const archivedTotal = Object.values(sessionsByWs).reduce((n, list) => n + archivedSessions(list, { query: '', sort: 'created' }).length, 0)
  /**
   * 批 D（ZS-13 / ZS-14）：会话行（主列表 / 归档区共用）——徽标（状态 + 未读）· 置顶 · 归档 · 删除确认条 ·
   * 子链入口（子链不单独成行；展开后每条可开只读对话视图 / 审计）。
   */
  const wrapOrder = (w: WorkspaceInfo, list: SessionInfo[]): string[] => {
    const saved = manualOrders[w.id] ?? []
    return [...saved, ...list.map((s) => s.sessionId).filter((id) => !saved.includes(id))]
  }
  /** 0.34.0 P1-6：手动排序拖拽落点——把正在拖的行插到目标行之前（端侧 localStorage 持久，不落链） */
  const dropSessionReorder = (w: WorkspaceInfo, targetSid: string, list: SessionInfo[]): void => {
    const drag = draggingSid
    setDraggingSid(null)
    if (!drag || drag.wsId !== w.id || drag.sid === targetSid) return
    const next = reorderSessionIds(wrapOrder(w, list), drag.sid, targetSid)
    const map = { ...manualOrdersRef.current, [w.id]: next }
    manualOrdersRef.current = map
    setManualOrders(map)
    writeManualOrders(kvStore(), map)
    setStatus('已调整手动排序（端侧列表态，不落链）')
  }
  const renderSessionRow = (w: WorkspaceInfo, s: SessionInfo, archived: boolean, badgeOf: (s: SessionInfo) => SessionBadge[], parentBadgeOf: (s: SessionInfo) => SessionBadge[]): ReactElement => {
    const children = childrenOf(sessionsByWs[w.id] ?? [], s.sessionId)
    const badges = children.length > 0 ? parentBadgeOf(s) : badgeOf(s)
    const hit = sessionQuery.trim() ? contentHits[w.id]?.find((h) => h.sessionId === s.sessionId) : undefined
    const isCurrent = selected?.id === w.id && openId === s.sessionId
    const childKey = runtimeKeyOf(w.id, s.sessionId)
    const confirming = confirmDelete !== null && confirmDelete.wsId === w.id && confirmDelete.sessionId === s.sessionId
    const upd = updatedLabelOf(s)
    const updHint = upd.full ? `最近更新：${upd.full}${upd.fromCreate ? '（尚无事件，取创建时刻）' : ''}` : undefined
    const renderBadges = (list: SessionBadge[]) =>
      list.length > 0 ? (
        <span className="sess-badges" data-testid="sess-badges">
          {list.map((b) => (
            <span key={b} className={`sess-badge b-${b}`} data-testid={`sess-badge-${b}`} title={BADGE_TITLE[b]}>{BADGE_LABEL[b]}</span>
          ))}
        </span>
      ) : null
    return (
      <div key={s.sessionId} className={`sess-wrap${archived ? ' archived' : ''}`}>
        <div
          className={`item sess${isCurrent ? ' sel' : ''}${s.pinned === true ? ' pinned' : ''}${sessionSort === 'manual' ? ' draggable' : ''}`}
          data-session-id={s.sessionId}
          data-testid="sess-row"
          draggable={sessionSort === 'manual'}
          onMouseEnter={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            setHoverSess({ ws: w, s, top: Math.max(8, Math.min(r.top, window.innerHeight - 190)), left: r.right + 8 })
          }}
          onMouseLeave={() => setHoverSess((cur) => (cur && cur.s.sessionId === s.sessionId ? null : cur))}
          onDragStart={(e) => {
            if (sessionSort !== 'manual') return
            setDraggingSid({ wsId: w.id, sid: s.sessionId })
            e.dataTransfer.effectAllowed = 'move'
            try { e.dataTransfer.setData('text/plain', s.sessionId) } catch { /* 忽略 */ }
          }}
          onDragOver={(e) => {
            if (sessionSort === 'manual' && draggingSid && draggingSid.wsId === w.id) e.preventDefault()
          }}
          onDrop={(e) => {
            if (sessionSort !== 'manual') return
            e.preventDefault()
            e.stopPropagation()
            dropSessionReorder(w, s.sessionId, (sessionsByWs[w.id] ?? []).filter((x) => !x.parentSessionId))
          }}
          onDragEnd={() => setDraggingSid(null)}
        >
          {editingId === s.sessionId ? (
            <input
              className="rename"
              value={editTitle}
              autoFocus
              onChange={(e) => setEditTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void commitRename(w, s.sessionId)
                if (e.key === 'Escape') setEditingId(null)
              }}
            />
          ) : (
            <button className="item-main" title={sessionRowHint(s)} onClick={() => void openSessionById(w, s.sessionId)}>
              <span className="ico">{s.pinned === true ? '📌' : '◇'}</span>
              <span className="sess-text">
                <b className="sess-tline">
                  <span className="sess-title">{s.title}</span>
                  {s.titleAuto === true ? <span className="sess-auto" data-testid="sess-auto" title="自动标题：取自首条消息前 ~24 字（重命名后不再自动派生）">自动</span> : null}
                  {draftKeys.has(draftKey(w.id, s.sessionId)) ? <span className="sess-draft" data-testid="sess-draft" title="有未发送的草稿（端侧保存，不落链）">✎ 草稿</span> : null}
                </b>
                <small className="sess-sub" title={updHint}>
                  {upd.short ? <span className="sess-time" data-testid="sess-time">更新 {upd.short}</span> : null}{upd.short ? ' · ' : ''}{s.eventCount} 事件
                </small>
                {hit && (
                  <small className="sess-hit" data-testid="sess-content-hit" title={`内容命中（seq ${hit.seq} · ${hit.kind}）：${hit.snippet}`}>
                    命中：{hit.snippet}
                  </small>
                )}
              </span>
            </button>
          )}
          {renderBadges(badges)}
          {children.length > 0 && (
            <button
              className={`mini sess-kids${childrenOpenKey === childKey ? ' open' : ''}`}
              data-testid="sess-kids"
              title={`${childrenOpenKey === childKey ? '收起' : '展开'} ${children.length} 条子链（归父展示；每条可开只读对话视图 / 审计）`}
              onClick={() => setChildrenOpenKey(childrenOpenKey === childKey ? null : childKey)}
            >
              {childChainLabel(children, badgeOf)}
            </button>
          )}
          <span className="sess-ops">
            {!archived && (
              <button className="mini" data-testid="sess-pin" title={s.pinned === true ? '取消置顶（端侧列表态，不落链）' : '置顶（置顶行恒排前；端侧列表态，不落链）'} onClick={() => void togglePinSession(w, s)}>
                {s.pinned === true ? '★' : '☆'}
              </button>
            )}
            <button className="mini" data-testid="sess-archive" title={archived ? '取消归档（回到主列表）' : '归档（主列表隐藏，归档区可见；运行中的会话不可归档）'} onClick={() => void setSessionArchived(w, s, !archived)}>
              {archived ? '↩' : '🗄'}
            </button>
            {!archived && (
              <button
                className="mini"
                title="重命名"
                onClick={() => {
                  setEditingId(s.sessionId)
                  setEditTitle(s.title)
                }}
              >
                ✎
              </button>
            )}
            <button className="mini danger" data-testid="sess-delete" title="删除（留痕，JSONL 保留；10 秒内可撤销）" onClick={() => setConfirmDelete({ wsId: w.id, sessionId: s.sessionId })}>
              ✕
            </button>
          </span>
        </div>
        {confirming && (
          <div className="sess-confirm" data-testid="sess-confirm" role="alert">
            <span>
              删除「{s.title}」？{s.eventCount} 事件{children.length > 0 ? ` · 级联子链 ${children.length} 条` : ''} · JSONL 保留（审计留痕）· {UNDO_DELETE_MS / 1000} 秒内可撤销
            </span>
            <button className="mini danger" data-testid="sess-confirm-ok" onClick={() => void confirmDeleteSession()}>
              删除
            </button>
            <button className="mini" data-testid="sess-confirm-cancel" onClick={cancelConfirmDelete}>
              取消
            </button>
          </div>
        )}
        {children.length > 0 && childrenOpenKey === childKey && (
          <div className="sess-children" data-testid="sess-children">
            {children.map((c) => {
              const cUpd = updatedLabelOf(c)
              const cHint = `子链（独立哈希链，授权卡在父会话处理）——点【对话】看只读对话视图\n${sessionRowHint(c)}`
              return (
              <div key={c.sessionId} className="item sess child" data-session-id={c.sessionId} data-testid="sess-child-row">
                <button className="item-main" title={cHint} onClick={() => void openChainView(w.id, s.sessionId, c.sessionId)}>
                  <span className="ico">⑂</span>
                  <span className="sess-text">
                    <b className="sess-tline"><span className="sess-title">{c.title}</span></b>
                    <small className="sess-sub" title={cUpd.full ? `最近更新：${cUpd.full}${cUpd.fromCreate ? '（尚无事件，取创建时刻）' : ''}` : undefined}>
                      {cUpd.short ? <span className="sess-time" data-testid="sess-time">更新 {cUpd.short}</span> : null}{cUpd.short ? ' · ' : ''}{c.eventCount} 事件
                    </small>
                  </span>
                </button>
                {renderBadges(badgeOf(c))}
                <span className="sess-ops always">
                  <button className="link-btn" data-testid="sess-child-chat" onClick={() => void openChainView(w.id, s.sessionId, c.sessionId)}>
                    对话 ↗
                  </button>
                  <button
                    className="link-btn"
                    data-testid="sess-child-audit"
                    onClick={() => {
                      setAuditFocus(c.sessionId)
                      setView('audit')
                    }}
                  >
                    审计 ↗
                  </button>
                </span>
              </div>
              )
            })}
          </div>
        )}
      </div>
    )
  }

  /** 批 D（ZS-14）：子链只读视图的状态行——父快照有在途授权且子链在跑 = 等待授权（在父会话）；子链自身提问卡 = 等待提问 */
  const chainStatusLine = (v: ChainViewState): string | null => {
    const childRt = runtimeMap.get(runtimeKeyOf(v.workspaceId, v.childId))
    const parentRt = runtimeMap.get(runtimeKeyOf(v.workspaceId, v.parentSessionId ?? ''))
    if (parentRt && parentRt.pendingAuthz.length > 0 && childRt && (childRt.phase === 'running' || childRt.activeTurnId !== null)) return '等待授权（在父会话）'
    if (childRt && childRt.pendingQuestions.length > 0) return '等待提问'
    return null
  }
  /** 0.32.0（S2）：子链视图行 = buildChatItems 同一投影（事件变才重算；增量缓冲不入 items——由 ChainView 单画） */
  const chainItems = useMemo(() => (chainView ? buildChatItems(chainView.events, undefined, true).items : []), [chainView?.events])
  /** 0.32.0（S2）：跟随开关（滚动位置驱动 / 【回到最新】）——只在运行态切换，收口 / 快照原样 */
  const setChainFollowNow = (follow: boolean): void => {
    setChainView((prev) => (prev ? setChainFollow(prev, follow) : prev))
  }

  return (
    <div
      className="app"
      data-sidebar-mode={shell.mode}
      data-sidebar-rail={shell.sidebarRail ? 'true' : 'false'}
      data-sidebar-open={shell.sidebarDrawerOpen ? 'true' : 'false'}
      data-dock-mode={shell.dockMode}
      style={{ '--sidebar-w': `${sidebarWidth}px` } as CSSProperties}
    >
      <aside className="sidebar">
        {/* ── 段一：视图导航 ─────────────────────────────── */}
        <div className="brand">
          <span className="logo">◈</span>
          <b>CAR Desktop</b>
          <button
            type="button"
            className="sb-collapse"
            data-testid="sidebar-collapse"
            aria-label={shell.sidebarRail ? '展开侧栏' : shell.mode === 'drawer' ? '关闭侧栏' : '收起侧栏'}
            title={shell.sidebarRail ? '展开侧栏' : shell.mode === 'drawer' ? '关闭侧栏' : '收起侧栏（56px 图标轨道）'}
            onClick={toggleSidebar}
          >
            {shell.sidebarRail ? '›' : '‹'}
          </button>
        </div>
        <button type="button" className="sec nav-group-head" data-testid="nav-group-workbench" aria-expanded={!navGroupCollapsed.workbench} title="工作台 — 工作区 / 会话（点击折叠/展开）" onClick={() => toggleNavGroupCollapsed('workbench')}>
          {navGroupCollapsed.workbench ? '▸' : '▾'} {NAV_GROUP_LABEL.workbench}
        </button>
        {!navGroupCollapsed.workbench && (<>
        {/* ── 段二：工作区分组（v0.3-R1：点击展开/收缩，会话嵌套展示在各组下） ── */}
        <div className="sec">
          工作区
          <button className="mini" onClick={() => void pickWorkspace()}>
            ＋ 注册
          </button>
        </div>
        <div className="list grow">
          {/* 批 D（ZS-13）：列表工具条——搜索（标题 / id 子串）· 排序（创建 / 更新）· 归档区开关 · 撤销条 */}
          <div className="sess-tools">
            <input
              className="sess-search"
              data-testid="sess-search"
              placeholder="搜索会话…"
              title="搜索会话（标题 / id 子串，Esc 清空）"
              value={sessionQuery}
              onChange={(e) => setSessionQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setSessionQuery('')
              }}
            />
            <button
              className="mini"
              data-testid="sess-sort"
              title={`排序：${sessionSort === 'created' ? '按创建时间（新在前）' : '按最近更新（新在前）'}——点击切换`}
              onClick={() => setSessionSort(sessionSort === 'created' ? 'updated' : 'created')}
            >
              {sessionSort === 'created' ? '按创建' : '按更新'}
            </button>
            <button
              className={`mini${sessionSort === 'manual' ? ' on' : ''}`}
              data-testid="sess-sort-manual"
              title="手动排序：拖动会话行调整顺序（端侧 localStorage 持久，不落链）"
              onClick={() => setSessionSort(sessionSort === 'manual' ? 'updated' : 'manual')}
            >
              手动
            </button>
            <button
              className={`mini${archiveFilter !== 'hide' ? ' on' : ''}`}
              data-testid="sess-archived-toggle"
              title={`归档三态：${ARCHIVE_FILTER_LABEL[archiveFilter]}——点击切换（隐藏归档 → 归档全部 → 仅归档）`}
              onClick={() => setArchiveFilter(nextArchiveFilter(archiveFilter))}
            >
              归档 {archivedTotal}{archiveFilter === 'all' ? ' · 全部' : archiveFilter === 'only' ? ' · 仅归档' : ''}
            </button>
          </div>
          {undoDelete && (
            <div className="sess-undo" data-testid="sess-undo" role="status">
              <span>已删除「{undoDelete.title}」（JSONL 保留）</span>
              <button className="mini" data-testid="sess-undo-btn" title={`撤销删除（${UNDO_DELETE_MS / 1000} 秒内）——翻回删除标志（含级联子链）`} onClick={() => void undoDeleteSession()}>
                撤销
              </button>
            </div>
          )}
          {workspaces.length === 0 && <div className="empty">尚未注册工作区</div>}
          {workspaces.map((w) => {
            const wsSessions = sessionsByWs[w.id] ?? []
            const isOpen = expandedSet.has(w.id)
            const hitSet = contentHitIdSet(contentHits[w.id])
            const groups = filteredSessionGroups(wsSessions, {
              query: sessionQuery,
              sort: sessionSort,
              archive: archiveFilter,
              manualOrder: manualOrders[w.id] ?? [],
              contentHitIds: hitSet,
            })
            const topSessions = groups.top
            const archivedList = groups.archived
            // 0.34.0 P1-6：水位线（默认 5 条 + 展开其余）；当前打开会话所在组 / 搜索 / 仅归档态自动展开
            const forceExpand = sessionQuery.trim().length > 0 || archiveFilter === 'only' || (selected?.id === w.id && openId !== null)
            const water = applyWaterline(topSessions, waterlineExpanded.has(w.id), forceExpand)
            const badgeOf = (s: SessionInfo): SessionBadge[] => {
              const ck = runtimeKeyOf(w.id, s.sessionId)
              const isCurrent = selected?.id === w.id && openId === s.sessionId
              return sessionBadges(runtimeMap.get(ck), !isCurrent && isUnread(readPosRef.current.get(ck), s.headSeq))
            }
            const parentBadgeOf = (s: SessionInfo): SessionBadge[] => {
              const own = badgeOf(s)
              const kids = childrenOf(wsSessions, s.sessionId).flatMap(badgeOf)
              return [...new Set([...own, ...kids])].sort((a, b) => BADGE_ORDER.indexOf(a) - BADGE_ORDER.indexOf(b))
            }
            return (
              <div key={w.id} className="ws-group">
                <div className={`item ws-head ${selected?.id === w.id ? 'sel' : ''}`} title={w.path}>
                  <button
                    className={`ws-chev${isOpen ? ' open' : ''}`}
                    title={isOpen ? '收起会话' : '展开会话'}
                    onClick={() => void toggleWs(w)}
                  >
                    ▶
                  </button>
                  <button className="item-main" onClick={() => void toggleWs(w)}>
                    <span className="ico">◆</span>
                    <span>
                      <b>{w.name}</b>
                      <small data-testid="ws-head-summary">{w.configPath ? 'config 已装载' : '无 car.config'} · {wsHeadSummary(wsSessions.filter((s) => !s.parentSessionId), parentBadgeOf)}</small>
                    </span>
                  </button>
                  <span className="ws-ops">
                    <button className="mini" title="在此工作区新建会话" onClick={() => void newSession(w)}>
                      ＋
                    </button>
                    <button
                      className="mini"
                      title="RepoWiki：生成/查看"
                      onClick={(e) => {
                        e.stopPropagation()
                        setView('repowiki')
                      }}
                    >
                      ⬡
                    </button>
                  </span>
                </div>
                {isOpen && (
                  <div className="ws-sessions">
                    {wsSessions.length === 0 && <div className="empty">此工作区暂无会话</div>}
                    {wsSessions.length > 0 && topSessions.length === 0 && archiveFilter !== 'only' && (
                      <div className="empty">{sessionQuery.trim() ? '没有匹配的会话' : archiveFilter === 'hide' ? '会话都在归档区' : '暂无可显示的会话'}</div>
                    )}
                    {water.visible.map((s) => renderSessionRow(w, s, false, badgeOf, parentBadgeOf))}
                    {water.beyond && (
                      <button
                        className="sess-waterline"
                        data-testid="sess-waterline-toggle"
                        title={`展开其余 ${water.hiddenCount} 条会话（默认水位线 ${5} 条）`}
                        onClick={() => setWaterlineExpanded((prev) => new Set(prev).add(w.id))}
                      >
                        显示其余 {water.hiddenCount} 条 ▾
                      </button>
                    )}
                    {archivedList.length > 0 && (archiveFilter !== 'hide' || archivedList.length > 0) && (
                      <>
                        <div className="sess-archived-head" data-testid="sess-archived-head">已归档 {archivedList.length}</div>
                        {archivedList.map((s) => renderSessionRow(w, s, true, badgeOf, parentBadgeOf))}
                      </>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
        {hoverSess && (() => {
          const upd = updatedLabelOf(hoverSess.s)
          const info = sessionHoverInfo(hoverSess.s, hoverSess.ws, upd)
          return (
            <div className="sess-hovercard" data-testid="sess-hovercard" role="tooltip" style={{ top: hoverSess.top, left: hoverSess.left }}>
              <b className="shc-title">{info.title}</b>
              <span className="shc-line">工作区：{info.wsName}</span>
              <span className="shc-line shc-path" title={info.wsPath}>{info.wsPath}</span>
              <span className="shc-line">会话 id：{info.sessionId}</span>
              <span className="shc-line">创建：{info.createdFull || '—'}</span>
              <span className="shc-line">最近更新：{info.updatedFull || '—'}{info.updatedFromCreate ? '（取创建时刻）' : ''}</span>
              <span className="shc-line">事件数：{info.eventCount}{hoverSess.s.archived === true ? ' · 已归档' : ''}{hoverSess.s.pinned === true ? ' · 已置顶' : ''}</span>
            </div>
          )
        })()}
        <div className="manual">
          <input
            placeholder="按绝对路径注册…"
            value={manualPath}
            onChange={(e) => setManualPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && manualPath.trim()) void addByPath()
            }}
          />
        </div>

        </>)}
        <button type="button" className="sec nav-group-head" data-testid="nav-group-manage" aria-expanded={!navGroupCollapsed.manage} title="管理台 — 安全 / 记忆 / 能力 / 知识 / 审计 / 仪表盘 / 插件 / MCP / 个性化 / 部署 / 设置（点击折叠/展开）" onClick={() => toggleNavGroupCollapsed('manage')}>
          {navGroupCollapsed.manage ? '▸' : '▾'} {NAV_GROUP_LABEL.manage}
        </button>
        {!navGroupCollapsed.manage && (<>
        <div className="sec">运行</div>
        {/* 左侧菜单布局优化：导航改为 2 列紧凑网格（标题单行；副标题移入 title——把高度还给工作区/会话列表） */}
        <div className="side-nav" data-testid="side-nav">
          <button className={`item ${view === 'plugins' ? 'sel' : ''}`} title="插件 — 装载报告 · 工具清单" onClick={() => setView('plugins')}>
            <span className="ico">⧉</span>
            <span><b>插件</b><small>装载报告 · 工具清单</small></span>
          </button>
          <button className={`item ${view === 'mcp' ? 'sel' : ''}`} title="MCP 服务 — 双传输 · 工具过授权门" onClick={() => setView('mcp')}>
            <span className="ico">⇄</span>
            <span><b>MCP 服务</b><small>双传输 · 工具过授权门</small></span>
          </button>
        </div>
        <div className="sec">治理</div>
        <div className="side-nav" data-testid="side-nav">
          <button className={`item ${view === 'audit' ? 'sel' : ''}`} title="审计流水 — 链校验 · 断链定位 · 取证" onClick={() => setView('audit')}>
            <span className="ico">≡</span>
            <span>
              <b>审计流水</b>
              <small>链校验 · 断链定位 · 取证</small>
            </span>
          </button>
          <button className={`item ${view === 'dash' ? 'sel' : ''}`} title="仪表盘 — 计量 · 按模型 · turn 明细" onClick={() => setView('dash')}>
            <span className="ico">▦</span>
            <span>
              <b>仪表盘</b>
              <small>计量 · 按模型 · turn 明细</small>
            </span>
          </button>
          <button className={`item ${view === 'security' ? 'sel' : ''}`} title="安全中心 — 文件规则 · 备份 · 策略" onClick={() => setView('security')}>
            <span className="ico">⛨</span>
            <span>
              <b>安全中心</b>
              <small>文件规则 · 备份 · 策略</small>
            </span>
          </button>
          <button className={`item ${view === 'memory' ? 'sel' : ''}`} title="记忆 — 白盒 CRUD · 落链可查" onClick={() => setView('memory')}>
            <span className="ico">❏</span>
            <span>
              <b>记忆</b>
              <small>白盒 CRUD · 落链可查</small>
            </span>
          </button>
          <button className={`item ${view === 'caps' ? 'sel' : ''}`} title="能力库 — 专家/技能/知识包 · 引用注入" onClick={() => setView('caps')}>
            <span className="ico">◆</span>
            <span>
              <b>能力库</b>
              <small>专家/技能/知识包 · 引用注入</small>
            </span>
          </button>
          <button className={`item ${view === 'settings' ? 'sel' : ''}`} title="设置 / 诊断 — doctor · 自定义端点" onClick={() => setView('settings')}>
            <span className="ico">◐</span>
            <span><b>设置 / 诊断</b><small>doctor · 自定义端点</small></span>
          </button>
          <button className={`item ${view === 'persona' ? 'sel' : ''}`} title="个性化 — 回复风格 · 自定义指令" onClick={() => setView('persona')}>
            <span className="ico">✦</span>
            <span><b>个性化</b><small>回复风格 · 自定义指令</small></span>
          </button>
          <button className={`item ${view === 'repowiki' ? 'sel' : ''}`} title="RepoWiki — 仓库文档 · 本地零上传" onClick={() => setView('repowiki')}>
            <span className="ico">⬡</span>
            <span><b>RepoWiki</b><small>仓库文档 · 本地零上传</small></span>
          </button>
          <button className={`item ${view === 'deploy' ? 'sel' : ''}`} title="部署 — 版本面 · 发布渠道" onClick={() => setView('deploy')}>
            <span className="ico">⇩</span>
            <span><b>部署</b><small>版本面 · 发布渠道</small></span>
          </button>
        </div>

        </>)}
        {/* ── 段三：底部 ─────────────────────────────────── */}
        <div className="side-foot">
          {view !== 'chat' && (
            <button className="btn" onClick={() => setView('chat')}>
              ← 返回会话
            </button>
          )}
          <div className="foot">事件级流式 · 与审计 JSONL 同源同序</div>
        </div>
        {!shell.sidebarRail && (
          <div
            className="sidebar-resizer"
            data-testid="sidebar-resizer"
            title="拖拽调整侧栏宽度（264–420px；双击复位 280px）"
            onMouseDown={startSidebarResize}
            onDoubleClick={resetSidebarWidth}
          />
        )}
      </aside>
      {shell.mode === 'drawer' && !shell.sidebarDrawerOpen && (
        <button
          type="button"
          className="sidebar-drawer-btn"
          data-testid="sidebar-drawer-btn"
          title="打开侧栏（窄屏抽屉）"
          aria-label="打开侧栏"
          onClick={() => setSidebarOpen(true)}
        >
          ☰
        </button>
      )}
      {shell.showBackdrop && (
        <div className="sidebar-backdrop" data-testid="sidebar-backdrop" title="点击关闭侧栏" onClick={() => setSidebarOpen(false)} />
      )}

      <main className="main">
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        {status && <div className="status">{status}</div>}
        {/* T-23：自动更新横幅（三段显式——下载/安装均为用户动作；error = 降级发布页手动下载入口） */}
        {update && (update.state === 'available' || update.state === 'downloading' || update.state === 'downloaded' || update.state === 'error') && (
          <div className={`update-banner ${update.state === 'error' ? 'danger' : ''}`} role="status">
            {update.state === 'available' && (
              <>
                <span>发现新版本 v{update.version}</span>
                <button className="btn" onClick={() => void window.car.downloadUpdate()}>
                  下载更新
                </button>
              </>
            )}
            {update.state === 'downloading' && <span>正在下载更新{update.version ? ` v${update.version}` : ''}… {update.percent ?? 0}%</span>}
            {update.state === 'downloaded' && (
              <>
                <span>更新 v{update.version} 已下载——安装后生效</span>
                <button className="btn primary" onClick={() => void window.car.installUpdate()}>
                  重启并安装
                </button>
              </>
            )}
            {update.state === 'error' && <span>更新失败：{update.message ?? '未知错误'}</span>}
            {(update.state === 'error' || update.state === 'available') && (
              <button className="btn" onClick={() => void window.car.openReleases()}>
                打开发布页（手动下载）
              </button>
            )}
          </div>
        )}
        {/* 批 B（S-04）：宿主进程状态条——exited = 阻塞性故障（在途回合与等待卡已中断；恢复不自动重放副作用）；
            ready 不显（常态）；旧代次状态在订阅处已丢弃 */}
        {hostStatus && hostStatus.status !== 'ready' && (
          <div className="update-banner danger" role="alert">
            {hostStatus.status === 'starting' ? (
              <span>宿主进程启动中…</span>
            ) : (
              <>
                <span>宿主进程已退出（退出码 {hostStatus.exitCode ?? '不可得'}）——在途回合与等待卡已中断，恢复不会自动重放任何操作。</span>
                {selected && openId && (
                  <button className="btn primary" onClick={() => void openSessionById(selected, openId)}>
                    重新打开并恢复
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {view === 'plugins' ? (
          <PluginsView selected={selected} />
        ) : view === 'mcp' ? (
          <McpView selected={selected} />
        ) : view === 'settings' ? (
          <SettingsView selected={selected} onEndpointChanged={() => setStatus('自定义端点已更新——新会话生效')} onKeybindingsChanged={() => setBindings(readBindings(kvStore()))} />
        ) : view === 'audit' ? (
          <AuditView selected={selected} sessions={sessions} focusSid={auditFocus} onFocused={() => setAuditFocus(null)} />
        ) : view === 'dash' ? (
          <DashView selected={selected} />
        ) : view === 'security' ? (
          <SecurityView />
  ) : view === 'memory' ? (
    <MemoryView selected={selected} openId={openId} events={events} onFail={fail} onStatus={setStatus} />
  ) : view === 'persona' ? (
    <PersonalizationView
      showFsCards={showFsCards}
      onShowFsCardsChange={(next) => {
        setShowFsCards(next)
        try { localStorage.setItem(SHOW_FS_CARDS_KEY, next ? '1' : '0') } catch { /* 端侧偏好降级 */ }
      }}
      showThinking={showThinking}
      onShowThinkingChange={(next) => {
        setShowThinking(next)
        try { localStorage.setItem(SHOW_THINKING_KEY, next ? '1' : '0') } catch { /* 端侧偏好降级 */ }
      }}
      showTodoPanel={showTodoPanel}
      onShowTodoPanelChange={(next) => {
        setShowTodoPanel(next)
        try { localStorage.setItem(SHOW_TODO_PANEL_KEY, next ? '1' : '0') } catch { /* 端侧偏好降级 */ }
      }}
      groupToolRuns={groupTools}
      onGroupToolRunsChange={setGroupTools}
      notifyEnabled={notifyEnabled}
      onNotifyEnabledChange={(next) => {
        setNotifyEnabledState(next)
        writeNotifyEnabled(kvStore(), next)
      }}
      onStatus={setStatus}
      onFail={fail}
    />
        ) : view === 'repowiki' ? (
          <RepoWikiView
            workspaces={workspaces}
            selected={selected}
            openId={openId}
            onStatus={setStatus}
            onFail={fail}
            wikiActiveRefs={activeWikiRefs}
            onWikiRefToggle={(pageId) => void toggleWikiRef(pageId)}
          />
        ) : view === 'deploy' ? (
          <DeployView update={update} probe={probe} onStatus={setStatus} onFail={fail} />
        ) : view === 'caps' ? (
          <CapabilityView selected={selected} openId={openId} onFail={fail} onStatus={setStatus} onChanged={capsChanged} />
        ) : openId && selected ? (
          <div className="chat-row">
          <section className={`chat${sessionWindow.view !== 'chat' ? ' alt-view' : ''}`}>
            {/* 0.33.0 会话窗口 P0-1/P0-2：会话头（标题 / 工作区 / 状态摘要 / 导出 / 右栏开关）+ View tabs + 折叠档位 */}
            <ChatHeader
              workspaceName={selected.name}
              workspacePath={selected.path}
              title={currentSession?.title ?? '未命名会话'}
              titleAuto={currentSession?.titleAuto === true}
              forkPoint={openForkPoint}
              status={{
                busy,
                queueCount: queueBanner.count,
                queuePaused: queueBanner.paused,
                pendingAuthz: pendings.length,
                pendingAsk: askCards.length,
                retryable: retryableTurns.length,
                policyLabel: policy === 'default' ? '默认安全' : policy === 'session' ? '会话内放行' : '只读模式',
                modelLabel: sessionModel ?? '默认模型',
              }}
              view={sessionWindow.view}
              onViewChange={(v) => updateSessionWindow({ view: v })}
              viewCounts={{
                ...(generatedFiles.length + fileChanges.length > 0 ? { files: String(generatedFiles.length + fileChanges.length) } : {}),
                ...(subchains.length > 0 ? { subchains: String(subchains.length) } : {}),
              }}
              foldMode={sessionWindow.foldMode}
              onFoldModeChange={(m) => updateSessionWindow({ foldMode: m })}
              collapseTiming={sessionWindow.collapseTiming}
              onCollapseTimingChange={(t) => updateSessionWindow({ collapseTiming: t })}
              onRename={renameCurrent}
              onExportAudit={() => void exportAudit()}
              onCopyMarkdown={() => void copySessionMarkdown()}
              onDownloadMarkdown={downloadSessionMarkdown}
              onDownloadZip={downloadSessionZip}
              onToggleDock={() => {
                if (dock.tabs.length === 0) {
                  // 首次打开右栏：优先落「产出」（有产出时）→「变更」→「谱系」
                  if (generatedFiles.length > 0) setProducedOpen(true)
                  else if (fileChanges.length > 0) setChangesOpen(true)
                  else setShowLineage(true)
                } else {
                  commitDock((prev) => toggleDockCollapsed(prev))
                }
              }}
              dockOpen={dockVisible}
              dockCount={dock.tabs.length}
              extraViews={extraViews}
              headerActions={headerActions}
              onHeaderAction={runHeaderAction}
              contextBar={{
                workspaceName: selected.name,
                workspacePath: selected.path,
                policy,
                onPolicyChange: (p) => void switchPolicy(p),
                showPolicy,
                onTogglePolicy: () => {
                  const next = !showPolicy
                  setShowPolicy(next)
                  if (next) { setShowCtx(false); setShowModelMenu(false); closeCapMenu() }
                },
                security: securitySummary,
                modelLabel: sessionModel ?? '默认模型',
                onOpenSecurity: () => setView('security'),
              }}
            />
            {sessionWindow.view === 'trace' && (
              <div className="session-altpane trace-pane" data-testid="session-trace-view">
                <AuditView selected={selected} sessions={sessions} focusSid={openId} />
              </div>
            )}
            {sessionWindow.view === 'files' && (
              <SessionFilesView
                files={generatedFiles}
                changes={fileChanges}
                onOpenFile={(f) => openFileViewer(f.abs, 'produced')}
                onOpenChange={(seq) => openDiff(seq)}
              />
            )}
            {sessionWindow.view === 'subchains' && (
              <div className="session-altpane subchains-pane" data-testid="session-subchains-view">
                <div className="sa-head">
                  <b>子链</b>
                  <span className="dim">
                    {subchains.length} 条 · subagent 派生（父会话 {selected.name}）
                  </span>
                </div>
                {subchains.length === 0 ? (
                  <div className="dim sa-empty">
                    本会话还没有派生子链——主 Agent 调 subagent 后，子链会在这里逐条列出（点击打开子链对话）。
                  </div>
                ) : (
                  <div className="sa-list">
                    {subchains.map((c) => (
                      <button
                        key={c.sessionId}
                        type="button"
                        className="sa-row"
                        data-testid="subchain-item"
                        data-child-id={c.sessionId}
                        onClick={() => void openChainView(selected.id, openId, c.sessionId)}
                      >
                        <span className="sa-ico">⑂</span>
                        <span className="sa-title">{c.title}</span>
                        <span className="dim sa-id">{c.sessionId}</span>
                        <span className="link-btn">打开子链 ↗</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            {sessionWindow.view !== 'chat' && sessionWindow.view !== 'trace' && sessionWindow.view !== 'files' && sessionWindow.view !== 'subchains' && (() => {
              const ext = getConversationView(sessionWindow.view)
              if (!ext) return null
              return (
                <div className="session-altpane registry-pane" data-testid={`registry-view-${ext.id}`} data-view-id={ext.id}>
                  {ext.render ? (
                    ext.render({ workspaceId: selected.id, sessionId: openId, events })
                  ) : (
                    <div className="dim sa-empty">扩展视图「{ext.label}」——由 ui-registry 注册（未提供 render，占位）</div>
                  )}
                </div>
              )
            })()}
            <div className="chat-toolbar">
              {/* CW-2（Q-CW5 合并只留一处）：策略档位下拉已移入会话头执行上下文条（WorkbenchContextBar）；/policy 命令仍开同一 showPolicy 菜单 */}
              {showRoutingBanner && lastRouting && (
                <div className={`routing-banner ${lastRouting.reason === 'exhausted' ? 'danger' : ''}`} role="status">
                  {lastRouting.reason === 'exhausted'
                    ? `⚠ 模型池全部候选不可用（重试 ${lastRouting.retries} 次）——已按序降级尝试，fail-visible 落链`
                    : `⚠ 模型池降级 → ${lastRouting.selected}（fallback · 重试 ${lastRouting.retries}——routing/decide 已落链）`}
                </div>
              )}
              {busy && <span className="live">● turn 进行中</span>}
              {/* 0.26.0 批 C（C4）：问题地图——各 user 消息摘要（纯派生）；点击按 seq 定位（先扩窗口） */}
              <div style={{ position: 'relative' }} data-pop-root>
                <button className="pill" data-testid="question-map" onClick={() => setShowQMap((v) => !v)} title="问题地图：本会话各问摘要（纯派生）——点击跳到该问">
                  🗺 {questionMap.length} 问 ▾
                </button>
                {showQMap && (
                  <div className="ctx-pop cap-menu">
                    {questionMap.length === 0 && <div className="empty">本会话还没有提问</div>}
                    {questionMap.map((q) => (
                      <button
                        key={q.seq}
                        className="mm-pick"
                        data-testid={`question-map-item-${q.seq}`}
                        title={q.text}
                        onClick={() => {
                          setShowQMap(false)
                          jumpToSeq(q.seq)
                        }}
                      >
                        <span className="mm-check">{q.index}</span>
                        <span className="mm-name">{q.summary}</span>
                        <small className="dim">seq {q.seq}</small>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {/* 布局优化：会话级操作（分叉 / 谱系）移到顶栏——输入区只留输入与模型相关控件 */}
              <button
                className="pill"
                data-testid="fork-session-btn"
                onClick={() => void forkSession()}
                title="分叉会话（整链复制为新会话——回到起点重新问/换模型重试，原链不动；子会话标题 ⎇ 谱系后缀）"
              >
                ⎇ 分叉
              </button>
              <button
                className={`pill${showLineage ? ' on' : ''}`}
                data-testid="lineage-btn"
                onClick={() => setShowLineage((v) => !v)}
                title="分叉谱系（工作区级树——分叉点/子会话数/同父分支对比；D-Z15-1）"
              >
                ⎇ 谱系
              </button>
              {/* CW-1（清单 H2 = Q-CW1）：工作区文件停靠页入口——不默认打开，按会话持久；只读浏览 + 搜索 + 右键动作 */}
              <button
                className={`pill${filesOpen ? ' on' : ''}`}
                data-testid="files-toggle"
                onClick={() => setFilesOpen((v) => !v)}
                title="工作区文件（只读浏览 / 路径与有限内容搜索 / 预览·引用·系统打开·资源管理器显示·复制路径）"
              >
                🗂 文件
              </button>
              {/* 0.28：会话产出入口——本会话 fs_write 落盘的文件数；点击开合右侧产出区（多块展示） */}
              {generatedFiles.length > 0 && (
                <button
                  className={`pill${producedOpen ? ' on' : ''}`}
                  data-testid="produced-toggle"
                  onClick={() => setProducedOpen((v) => !v)}
                  title="会话生成的文件（fs_write 落盘）——在右侧产出区逐块查看内容"
                >
                  📄 产出 {generatedFiles.length} ▸
                </button>
              )}
              {/* 0.30.0 批 E（E1）：会话级「全部变更」入口——本会话 fs_write / fs_delete 成功变更数（去重文件数） */}
              {fileChanges.length > 0 && (
                <button
                  className={`pill${changesOpen ? ' on' : ''}`}
                  data-testid="changes-toggle"
                  onClick={() => setChangesOpen((v) => !v)}
                  title="本会话的全部文件变更（新建 / 覆盖 / 删除——每次成功变更可查看 diff、安全还原）"
                >
                  ✎ 变更 {changeStatsOf(fileChanges).files} ▸
                </button>
              )}
              {/* 0.26.0 批 C（ZS-10）：会话切换器（Ctrl+K）——当前工作区会话清单按标题/ID 过滤 */}
              {showSwitcher && (
                <div className="ctx-pop cap-menu" data-pop-root data-testid="session-switcher">
                  <input
                    className="mm-search"
                    placeholder="切换会话（标题 / ID）…"
                    value={switcherQuery}
                    autoFocus
                    onChange={(e) => setSwitcherQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') setShowSwitcher(false)
                    }}
                  />
                  {sessions
                    .filter((s) => (switcherQuery.trim() ? (s.title + s.sessionId).toLowerCase().includes(switcherQuery.trim().toLowerCase()) : true))
                    .map((s) => {
                      const upd = updatedLabelOf(s)
                      return (
                        <button
                          key={s.sessionId}
                          className="mm-pick"
                          title={sessionRowHint(s)}
                          onClick={() => {
                            setShowSwitcher(false)
                            if (selected) void openSessionById(selected, s.sessionId)
                          }}
                        >
                          <span className="mm-check">{s.sessionId === openId ? '✓' : ''}</span>
                          <span className="mm-name">
                            {s.parentSessionId ? '〔子 Agent〕' : ''}
                            {s.title}
                          </span>
                          {upd.short ? <small className="dim mm-time" data-testid="sess-time">更新 {upd.short}</small> : null}
                          <small className="dim mm-id">{s.sessionId}</small>
                        </button>
                      )
                    })}
                  {sessions.length === 0 && <div className="empty">当前工作区没有会话</div>}
                </div>
              )}
              {openForkPoint && (
                <div className="forkpoint-line" data-testid="forkpoint-line" role="status">
                  ⎇ 从父会话第 {openForkPoint.upToSeq} 条消息分出（源 {openForkPoint.fromSessionId}——公共历史 = 分叉点之前；父链分叉后仍可写）
                </div>
              )}
              {/* 0.24.0（ZS-1）：队列横幅三态——暂停（停止 / 回合失败后，给【继续队列】入口）/ 续跑提示 / 不显 */}
              {queueBanner.show && queueBanner.paused && (
                <div className="steer-banner queue-paused" data-testid="queue-paused-banner" role="status">
                  队列已暂停——{queueBanner.count} 条排队消息不再自动续跑（回合被停止或失败收口）
                  <button
                    className="btn"
                    data-testid="queue-resume"
                    title="解除暂停并按落链序续跑全部排队消息（turn:resume——不重跑已收口的回合）"
                    onClick={() => void resumeQueue()}
                  >
                    继续队列
                  </button>
                  <span className="dim">或对待执行消息逐条【撤回】【编辑】</span>
                </div>
              )}
              {queueBanner.show && !queueBanner.paused && (
                <div className="steer-banner" role="status">
                  引导会话，消息将被发出但模型不会中断——待执行 {queueBanner.count} 条（当前 turn 收口后按落链序 FIFO 续跑）
                </div>
              )}
              {retryableTurns.length > 0 && (
                <div className="steer-banner" data-testid="retry-bar" role="status">
                  恢复报告：{retryableTurns.length} 条未执行输入可重发为新回合（原中断链不改写——不自动重跑）
                  {retryableTurns.map((t) => (
                    <button key={t.turnId} className="btn" onClick={() => void retryTurn(t)} title={t.text}>
                      重发 {t.turnId}（{t.dispatched === 'yes' ? '已派发中断' : t.dispatched === 'no' ? '从未派发' : '旧链未知'}）
                    </button>
                  ))}
                </div>
              )}
            </div>
            {showCtx && usage && (
              <div className="ctx-pop ctx-up ctx-float" data-pop-root>
                <div className="cp-head">
                  <b style={pct != null ? { color: pctColor } : undefined}>
                    {contextWindow ? (pct != null ? Math.round(pct) + '%' : '—') : '窗口未声明'}
                  </b>
                  <span className="mono dim">
                    {contextWindow ? `${fmtTok(lastUsed)} / ${Math.round(contextWindow / 1000)}k` : `最近请求 ${fmtTok(lastUsed)}`}
                  </span>
                </div>
                <div className="ctx-segbar"><i style={{ width: (pct ?? 0) + '%', background: pctColor }} /></div>
                {contextWindow ? (
                  <div className="cp-note dim">自动压缩阈值 {COMPACTION_THRESHOLD_PCT}%——回合开始前超过即自动压缩；回合进行中超过建议立即压缩（模型菜单「立即压缩」）</div>
                ) : (
                  <div className="cp-note dim">D-C5：窗口未声明不显示百分比——模型菜单「上下文窗口声明」选择后启用</div>
                )}
                <div className="cp-sec">最近请求（usage 事件真实值，缺失不估算）</div>
                {usage.segments && (
                  <div className="cp-row"><span>思考输出（reasoning_tokens，provider 真实细分）</span><b className="mono">{fmtTok(usage.segments.reasoningTokens)}</b></div>
                )}
                <div className="cp-row"><span>占用</span><b className="mono">{fmtTok(lastUsed)}</b></div>
                <div className="cp-row"><span>in / out</span><b className="mono">{fmtTok(usage.lastInput)} / {fmtTok(usage.lastOutput)}</b></div>
                <div className="cp-row"><span>平均缓存命中率</span><b className="mono">{usage.input + usage.cacheRead > 0 ? Math.round(usage.cacheRead / (usage.input + usage.cacheRead) * 100) + '%' : '—'}</b></div>
                <div className="cp-sec">累计（会话全链）</div>
                <div className="cp-row"><span>turn 数 · 请求</span><b className="mono">{usage.turns} · {usage.requests}</b></div>
                <div className="cp-row"><span>usage 覆盖率</span><b className="mono">{usage.coverage == null ? '—' : Math.round(usage.coverage * 100) + '%'}</b></div>
                <div className="cp-row"><span>in · out · 缓存读 · 缓存写</span><b className="mono">{fmtTok(usage.input)} · {fmtTok(usage.output)} · {fmtTok(usage.cacheRead)} · {fmtTok(usage.cacheCreation)}</b></div>
                {/* FR-2：演化侧只读分项（执行 / 演化分账）——一次性 log 的用量不进上面的主链累计；无演化叙事时整行不渲染 */}
                {usage.evolution && (
                  <div className="cp-row" data-testid="usage-evolution-row"><span>其中演化（记忆进化 · 不计主链）</span><b className="mono">{usage.evolution.runs} 次 · {fmtTok(usage.evolution.input)} · {fmtTok(usage.evolution.output)} · {fmtTok(usage.evolution.cacheRead)} · {fmtTok(usage.evolution.cacheCreation)}</b></div>
                )}
                <div className="cp-sec">注入与派生（最近一次）</div>
                {lastInjectionEvent && (
                  <div className="cp-row">
                    <span>记忆注入（D-C3 行位真值——system 落链，Model-visible means logged）</span>
                    <b>
                      {String((lastInjectionEvent.meta as Record<string, unknown>)['count'] ?? '?')} 条 · {String((lastInjectionEvent.meta as Record<string, unknown>)['chars'] ?? '?')} 字符
                    </b>
                  </div>
                )}
                {lastCapInjection && (
                  <div className="cp-row">
                    <span>能力引用注入（D-C3 行位真值——当轮活跃引用集渲染）</span>
                    <b>
                      {String((lastCapInjection.meta as Record<string, unknown>)['count'] ?? '?')} 条 · {String((lastCapInjection.meta as Record<string, unknown>)['chars'] ?? '?')} 字符
                    </b>
                  </div>
                )}
                {lastCapInjection && Array.isArray((lastCapInjection.meta as Record<string, unknown>)['warnings']) && (
                  <div className="cp-row" style={{ color: 'var(--warn, #b97d10)' }}>
                    {((lastCapInjection.meta as Record<string, unknown>)['warnings'] as unknown[]).map((w, i) => (
                      <div key={i}>{String(w)}</div>
                    ))}
                  </div>
                )}
                {(attachFulltextInjected > 0 || attachPathRefCount > 0) && (
                  <div className="cp-row">
                    <span>附件注入（D-C3 行位真值——file/attach 落链，D-C6 实测字符计）</span>
                    <b>
                      {attachFulltextInjected > 0 ? `全文 ${attachFulltextInjected} 字符` : ''}
                      {attachFulltextInjected > 0 && attachPathRefCount > 0 ? ' · ' : ''}
                      {attachPathRefCount > 0 ? `路径登记 ${attachPathRefCount} 个（按需读取）` : ''}
                    </b>
                  </div>
                )}
                {lastPersonaEvent && (
                  <div className="cp-row">
                    <span>风格指令（persona 注入——实时跟随，压缩后重注）</span>
                    <b>{String((lastPersonaEvent.meta as Record<string, unknown>)['chars'] ?? '?')} 字符</b>
                  </div>
                )}
                {lastUserProfileEvent && (
                  <div className="cp-row">
                    <span>长期记忆（user-profile 注入——跨工作区，实时跟随）</span>
                    <b>{String((lastUserProfileEvent.meta as Record<string, unknown>)['chars'] ?? '?')} 字符</b>
                  </div>
                )}
                {subagentSpawns.length > 0 && (
                  <div className="cp-row">
                    <span>子 Agent（subagent/spawn 链上真值——活跃 = 未 join / kill / exit 收口）</span>
                    <b>活跃 {subagentActive} · 累计 {subagentSpawns.length}</b>
                  </div>
                )}
              </div>
            )}
            {authzSel.size > 0 && (
              <div className="authz batch" data-testid="authz-batch-bar">
                <div className="authz-head">
                  <b>批量决策（{authzSel.size} 项已选）</b>
                  <button className="btn sm" onClick={() => setAuthzSel(new Set())}>清除勾选</button>
                </div>
                <input
                  className="authz-note"
                  placeholder="批量附注（可选，≤500 字符——随每卡决策落审计链）"
                  maxLength={500}
                  value={authzBatchNote}
                  onChange={(e) => setAuthzBatchNote(e.target.value)}
                />
                <div className="authz-actions">
                  <button className="btn primary" onClick={() => void respondBatch('once')}>
                    批准所选（本次）
                  </button>
                  <button className="btn" onClick={() => void respondBatch('session')}>
                    批准所选（会话内）
                  </button>
                  <button className="btn danger" onClick={() => void respondBatch('deny')}>
                    拒绝所选
                  </button>
                </div>
              </div>
            )}
            {/* v0.20.0 提问窗口卡（ask_user——授权卡同族内联卡；无限等待（2026-11-28 用户裁决），
                停止回合 = 兜底逃生；提交 = 整卡一次交回，toolResult 落链审计可查） */}
            {askCards.map((card) => {
              const draft = askDrafts[card.requestId] ?? EMPTY_ASK_DRAFT
              return (
                <div className="authz ask-card" key={card.requestId} data-testid="ask-card">
                  <div className="authz-head">
                    <b>提问窗口</b>
                    <span className="dim">{card.questions.length} 问 · 等待作答（无超时——停止回合可跳过）</span>
                    {/* 0.34.0 P1-9：可选提问计时（只提示，不自动提交 / 不关闭） */}
                    <QuestionTimer since={card.ts} now={nowTick} />
                  </div>
                  {card.questions.map((q: AskQuestion, qi: number) => {
                    const sel = draft.selected[qi] ?? []
                    const other = draft.other[qi] ?? ''
                    const multi = q.multiSelect === true
                    const answeredQ = sel.length > 0 || other.trim().length > 0
                    const picked = !multi && sel.length === 1 ? q.options.find((o) => o.label === sel[0]) : undefined
                    return (
                      <div className={`ask-q${answeredQ ? ' answered' : ''}`} key={qi}>
                        <div className="ask-q-head">
                          {q.header && <span className="ask-header">{q.header}</span>}
                          <span className="ask-q-text">{q.question}</span>
                          {multi && <span className="dim">多选</span>}
                        </div>
                        {q.options.length > 0 && (
                          <div className="ask-opts">
                            {q.options.map((o) => {
                              const on = sel.includes(o.label)
                              return (
                                <button
                                  key={o.label}
                                  className={`ask-opt${on ? ' on' : ''}`}
                                  title={o.description}
                                  onClick={() => toggleAskOption(card.requestId, qi, o.label, multi)}
                                >
                                  <span className="ask-mark">{multi ? (on ? '☑' : '☐') : on ? '◉' : '○'}</span>
                                  <span className="ask-label">{o.label}</span>
                                  <small>{o.description}</small>
                                </button>
                              )
                            })}
                          </div>
                        )}
                        {picked?.preview != null && <pre className="ask-preview">{picked.preview}</pre>}
                        <input
                          className="ask-other"
                          placeholder="其他（自由输入——可代替选项作答）"
                          value={other}
                          onChange={(e) => setAskOther(card.requestId, qi, e.target.value)}
                        />
                        <input
                          className="ask-other ask-note"
                          placeholder="附注（可选——随作答落链，≤500 字符）"
                          maxLength={500}
                          value={draft.note[qi] ?? ''}
                          onChange={(e) => setAskNote(card.requestId, qi, e.target.value)}
                        />
                      </div>
                    )
                  })}
                  <div className="authz-actions">
                    <button
                      className="btn primary"
                      data-testid="ask-submit"
                      disabled={!askAllAnswered(card, draft)}
                      title={askAllAnswered(card, draft) ? '提交作答（逐问答复按序交回模型）' : '每问至少选择一个选项或填写自由输入'}
                      onClick={() => void submitAsk(card)}
                    >
                      提交作答
                    </button>
                    <button
                      className="btn"
                      title="停止当前回合——全部问题按未答收口（toolResult「未答」落链，模型自行继续）"
                      onClick={() => {
                        // 0.23.0（S-01/#3）：期望回合锚定（提问卡停在 ask 所在回合——不符时宿主拒绝误停）；
                        // 批 C（S-06）：运行中回合取自运行时快照 activeTurnId
                        if (selected && openId) void window.car.abortTurn(selected.id, openId, activeTurnId ?? undefined).catch(fail)
                      }}
                    >
                      停止回合（全部未答收口）
                    </button>
                  </div>
                </div>
              )
            })}
            {pendings.map((p) => {
              const cd = Math.max(0, Math.ceil((p.ts + p.timeoutMs - nowTick) / 1000))
              return (
                <div className="authz" key={p.requestId} data-testid="authz-card" data-request-id={p.requestId}>
                  <div className="authz-head">
                    <label className="authz-sel">
                      <input
                        type="checkbox"
                        checked={authzSel.has(p.requestId)}
                        onChange={(e) => {
                          setAuthzSel((prev) => {
                            const n = new Set(prev)
                            if (e.target.checked) n.add(p.requestId)
                            else n.delete(p.requestId)
                            return n
                          })
                        }}
                      />
                      <b>M3 授权门</b>
                    </label>
                    <span className={`timer ${cd <= 10 ? 'hot' : ''}`}>{cd}s 后超时默认拒绝</span>
                  </div>
                  <div className="authz-body">
                    工具 <code>{p.tool}</code> · 目标 <code>{p.resource}</code>（{p.capability}）
                    {/* 0.25.0（ZS-5）：定位到聊天流里对应的工具卡（仅本流有该卡时给——子 Agent 子链上的调用在父流无卡） */}
                    {p.callId !== undefined && toolCardCallIds.has(p.callId) && (
                      <button
                        className="link-btn"
                        data-testid="authz-jump-tool"
                        title="定位到聊天流里这次调用的工具卡（滚动 + 闪一下）"
                        onClick={() => flashRow(toolCardSelector(p.callId!))}
                      >
                        定位工具卡 ↗
                      </button>
                    )}
                  </div>
                  {/* 0.37.0（清单 F2 d）：因何问我——落到人审门前命中的 ask 规则（只给规则 id 与注记，不带资源原文）；
                      命令安全 ask 的卡由下方规则清单逐条承载，不重复出这一行 */}
                  {p.reason !== undefined && p.reason.length > 0 && !(p.commandRules !== undefined && p.commandRules.length > 0) && (
                    <div className="authz-why" data-testid="authz-why">
                      因何问我：{p.reason}
                    </div>
                  )}
                  {/* 0.36.1（清单 C13 ②）：命令安全 ask 命中的全部规则——复合命令逐条列出（旧卡只显示命令本身，
                      首中规则之外的命中被遮蔽）；已豁免的规则标明，仍列出 */}
                  {p.commandRules !== undefined && p.commandRules.length > 0 && (
                    <div className="authz-rules" data-testid="authz-command-rules">
                      <div>{formatCommandRulesHeading(p.commandRules)}</div>
                      <ol>
                        {p.commandRules.map((r) => (
                          <li key={r.id}>{formatCommandRule(r)}</li>
                        ))}
                      </ol>
                    </div>
                  )}
                  <input
                    className="authz-note"
                    placeholder="附注（可选，≤500 字符——批准/拒绝理由随决策落审计链）"
                    maxLength={500}
                    value={authzNotes[p.requestId] ?? ''}
                    onChange={(e) => setAuthzNotes((prev) => ({ ...prev, [p.requestId]: e.target.value }))}
                  />
                  <div className="authz-actions">
                    <button className="btn primary" onClick={() => void respond('once', p.requestId, authzNotes[p.requestId])}>
                      批准本次
                    </button>
                    <button className="btn" onClick={() => void respond('session', p.requestId, authzNotes[p.requestId])}>
                      本次会话内始终允许
                    </button>
                    <button className="btn danger" onClick={() => void respond('deny', p.requestId, authzNotes[p.requestId])}>
                      拒绝
                    </button>
                  </div>
          </div>
        )
      })}
            {hitl && hitl.phase === 'detect' && (
              <div className="authz" data-testid="browser-hitl-card">
                <div className="authz-head">
                  <b>浏览器接管</b>
                  <span className="timer hot">{hitl.deadlineTs ? `${Math.max(0, Math.ceil((hitl.deadlineTs - nowTick) / 1000))}s` : ''} 后转 waiting</span>
                </div>
                <div className="authz-body">
                  检测到登录/验证特征（{hitl.reason ?? '确定性规则'}）——请在受控窗口完成
                  <code>{hitl.url.slice(0, 60)}</code>
                </div>
                <div className="authz-actions">
                  <button className="btn primary" onClick={() => void window.car.browserFocus()}>
                    去受控窗口
                  </button>
                </div>
              </div>
            )}
            {/* 0.28 浮动停靠坞（2026-12-20 用户令「待办和状态默认缩起，并且浮在右上角，只占会话窗口 1/3」）：
                .chat-body = 消息区容器（定位上下文）；.dock-layer = 等大绝对定位层（不拦点击，消息照常可读可滚）；
                .dock-float = 右上角浮层——宽 = 会话窗口 1/3、高不越过消息区（永不盖住输入卡）。待办 / 状态面板落入其中 */}
            <div className="chat-body">
            <div className="dock-layer" data-testid="side-dock-layer">
            <div className="dock-float" data-testid="side-dock">
            {/* v0.20.0：待办面板（todo_write 链投影——最新调用全量覆写即真值；开关 ON 且链上有
                待办时呈现；纯展示面不进模型上下文） */}
            {showTodoPanel && todoState && todoState.todos.length > 0 && (
              <div className="subagent-panel todo-panel" data-testid="todo-panel">
                <div className="sp-head" onClick={() => setTodoOpen(!todoOpen)} title={todoOpen ? '收起待办面板' : '展开待办面板'}>
                  <b>待办</b>
                  <span className="sp-badge">{todoState.todos.filter((t) => t.status === 'done').length}/{todoState.todos.length} 完成</span>
                  {todoState.todos.some((t) => t.status === 'in_progress') && (
                    <span className="sp-badge warn">{todoState.todos.filter((t) => t.status === 'in_progress').length} 进行中</span>
                  )}
                  <span className="sp-flex" />
                  <span className="dim" title={`链上第 ${todoState.seq} 条事件（todo_write 全量覆写——审计页逐条可查）`}>更新于 #{todoState.seq}</span>
                  <span className={`sp-caret${todoOpen ? ' open' : ''}`}>▾</span>
                </div>
                {todoOpen && (
                  <>
                    <div className="sp-body">
                      {todoState.todos.map((t, i) => (
                        <div key={i} className={`sp-row todo-row ${t.status}`}>
                          <span className={`todo-mark ${t.status}`}>{t.status === 'done' ? '✓' : t.status === 'in_progress' ? '◐' : '○'}</span>
                          <span className={`sp-task${t.status === 'done' ? ' todo-done-text' : ''}`} title={t.content}>{t.content}</span>
                          <span className="dim">{t.status === 'done' ? '已完成' : t.status === 'in_progress' ? '进行中' : '待办'}</span>
                        </div>
                      ))}
                    </div>
                    <div className="sp-foot">
                      待办 = 模型 todo_write 全量覆写（链上最新 toolCall 即真值——历次覆写审计页逐条可查）·
                      面板为展示投影，隐藏不影响链上事实
                    </div>
                  </>
                )}
              </div>
            )}
            {/* T-FV-2：任务进程条（原型 summaryPanel 同构——胶囊头 spinner/秒表/N 后台/展开策略三态 +
                任务行 [bash|子代理] 类型徽标/停止按钮/输出尾部；底注 = 语义口径） */}
            {(busy || taskRows.length > 0 || runProgress != null) && (
              <div className="subagent-panel task-panel" data-testid="task-panel">
                <div
                  className="sp-head"
                  onClick={() => setTaskPanelOpen(!taskPanelExpanded)}
                  title={taskPanelExpanded ? '收起状态面板' : '展开状态面板'}
                >
                  {(busy || activeTaskCount > 0 || runProgress != null) && <span className="sp-spin" />}
                  <b>状态</b>
                  {/* CR-2（R6 状态面板）：轮次 / 步数 / 预算环（四维预算里最紧的一维；≥80% 琥珀色 = 即将止损） */}
                  {runProgress && (
                    <span className="sp-progress" data-testid="run-progress">{progressSummary(runProgress)}</span>
                  )}
                  {runProgress && runPct !== null && (
                    <RunBudgetRing pct={runPct} amber={budgetAmber(runProgress.budget)} />
                  )}
                  {/* CR-2（R5 当前活动行）：动词 + 持续时间；单个工具超过 60 秒追加【可停止】（与输入区停止同一入口） */}
                  {runActivity && (
                    <span className={`sp-activity${runActivity.stoppable ? ' stoppable' : ''}`} data-testid="run-activity">
                      {runActivity.text}
                      {runActivity.stoppable && (
                        <button
                          className="mini"
                          data-testid="activity-stop"
                          title="这个工具已运行超过 60 秒——停止当前回合（与输入区【停止】同一入口；排队回合暂停）"
                          onClick={(e) => {
                            e.stopPropagation()
                            void stop()
                          }}
                        >
                          可停止
                        </button>
                      )}
                    </span>
                  )}
                  {busy && turnStartTs != null && <span className="sp-elapsed">{formatDuration(nowTick - turnStartTs)}</span>}
                  {turnQueue.length > 0 && <span className="sp-badge" title={turnQueue.map((q) => q.turnId).join(' → ')}>排队 {turnQueue.length}</span>}
                  {activeTaskCount > 0 && <span className="sp-badge">{activeTaskCount} 后台</span>}
                  {pendings.length > 0 && <span className="sp-badge warn">授权等待 {pendings.length}</span>}
                  {askCards.length > 0 && <span className="sp-badge warn">提问等待 {askCards.length}</span>}
                  {!busy && activeTaskCount === 0 && taskRows.length > 0 && <span className="dim">{taskRows.length} 项记录</span>}
                  <span className="sp-flex" />
                  <button
                    className="sp-strategy"
                    title={`状态面板展开策略：${TASK_PANEL_LABEL[taskPanelPolicy]}（点击切换）`}
                    onClick={(e) => {
                      e.stopPropagation()
                      const next: TaskPanelPolicy = taskPanelPolicy === 'auto' ? 'always' : taskPanelPolicy === 'always' ? 'collapsed' : 'auto'
                      setTaskPanelPolicy(next)
                      writeTaskPanelPolicy(next)
                      setTaskPanelOpen(null)
                    }}
                  >
                    ⛶ {TASK_PANEL_LABEL[taskPanelPolicy]}
                  </button>
                  <button
                    className="sp-strategy"
                    title="后台任务完成自动唤醒（缺省关=徽标提醒档；开启后任务自然退出将自动追加引导，下一回合交付模型消费——花 token 的自动行为显式开关）"
                    onClick={(e) => {
                      e.stopPropagation()
                      const next = !(bashWakeup === true)
                      setBashWakeup(next)
                      window.car
                        .bashWakeupSet(next)
                        .then((s) => setBashWakeup(s.autoWakeup))
                        .catch(fail)
                    }}
                  >
                    {bashWakeup === true ? '自动唤醒 开' : '自动唤醒 关'}
                  </button>
                  <span className={`sp-caret${taskPanelExpanded ? ' open' : ''}`}>▾</span>
                </div>
                {taskPanelExpanded && (
                  <div className="sp-body">
                    {taskRows.map((r: TaskRow) => {
                      // 0.32.0 翻案⑧（S3）：子代理行尾部输出——子链最后一条落链 assistant 文本的末行 + 计数
                      //（数据来自子链推送归并的尾部缓存；仅当前父会话的子链有缓存——未尽事宜见设计注记 §3.2）
                      const tail = r.kind === 'subagent' ? subagentTailsRef.current.get(runtimeKeyOf(selected?.id ?? '', r.id)) : undefined
                      const tailLine = r.kind === 'subagent' ? tailLineOf(tail) : null
                      return (
                      <Fragment key={r.kind + r.id}>
                      <div className={`sp-row ${r.state}`}>
                        <span className={`sp-type ${r.kind}`}>{r.kind === 'bash' ? 'bash' : '子代理'}</span>
                        <span className={`sp-state ${r.state}`}>
                          {r.state === 'active'
                            ? `运行中 ${formatDuration(nowTick - r.startedTs)}`
                            : r.state === 'joined'
                              ? '已汇合'
                              : r.state === 'killed'
                                ? '已终止'
                                : r.state === 'stopped'
                                  ? '已停止'
                                  : r.kind === 'subagent'
                                    ? '已收口·未汇合（主回合已结束——子链可查）'
                                    : `已完成 exit=${r.exitCode ?? '—'}${r.durationMs != null ? ` · ${formatDuration(r.durationMs)}` : ''}`}
                        </span>
                        <span className="sp-task" title={r.title}>{r.title.slice(0, 56) || '(无描述)'}</span>
                        {/* C7（AD-2）：完成徽标（提醒档缺省面）；F-P4：徽标可点 = 一键接回引导（显式用户动作，
                            与自动唤醒开关无关——deny-by-default 精神：点击即授权） */}
                        {r.kind === 'bash' && r.state === 'done' && !r.consumed && (
                          <button
                            className="tag ok sp-reclaim"
                            title="一键接回：追加一条结果取回引导（busy 时走 steer FIFO 下一回合交付模型；落链与手打引导同形态）"
                            onClick={(e) => {
                              e.stopPropagation()
                              void sendText(`[后台任务结果取回] 后台任务 ${r.id} 已完成，请用 bash_output 读取其尾部输出并按任务语义继续。`)
                            }}
                          >
                            结果待取回
                          </button>
                        )}
                        {r.kind === 'bash' && r.state === 'done' && r.exitCode != null && r.exitCode !== 0 && <span className="dim">exit={r.exitCode}</span>}
                        {r.joinReason && <span className="dim">reason={r.joinReason}</span>}
                        {r.state === 'active' && selected && openId && (
                          <button
                            className="sp-stop"
                            onClick={() => {
                              const call = r.kind === 'bash' ? window.car.bashKill(selected.id, openId, r.id) : window.car.killSubagent(selected.id, openId, r.id)
                              void call
                                .then(() => setStatus(r.kind === 'bash' ? `后台任务已发终止信号（bash/kill 落链）` : `子 Agent 已发终止信号（subagent/kill 落链）`))
                                .catch(fail)
                            }}
                          >
                            停止
                          </button>
                        )}
                        {r.kind === 'subagent' && (
                          <>
                            {/* 批 D（ZS-14）：「子链 ↗」拆两入口——对话（只读对话视图）/ 审计（原文） */}
                            <button
                              className="link-btn"
                              data-testid="sp-chain-chat"
                              title="子链只读对话视图（session:open 回放快照；授权卡在父会话处理）"
                              onClick={() => {
                                if (!selected || !openId) return
                                void openChainView(selected.id, openId, r.id)
                              }}
                            >
                              对话 ↗
                            </button>
                            <button className="link-btn" data-testid="sp-chain-audit" onClick={() => { setAuditFocus(r.id); setView('audit') }}>审计 ↗</button>
                          </>
                        )}
                        {r.kind === 'bash' && (
                          <button className="link-btn" onClick={() => void toggleBashOut(r.id)}>
                            {bashOutFor === r.id ? '收起输出' : '输出 ↗'}
                          </button>
                        )}
                      </div>
                      {r.kind === 'subagent' && tailLine !== null && (
                        <div className="sp-tail" data-testid="sp-tail" data-subagent-id={r.id} data-tick={tailsTick}>
                          <span className="sp-tail-line" title={tailLine}>{tailLine}</span>
                          <span className="sp-tail-count">{tailCountText(tail)}</span>
                        </div>
                      )}
                      </Fragment>
                      )
                    })}
                    {bashOutFor && bashOutData && bashOutData.taskId === bashOutFor && (
                      <div className="sp-out-wrap">
                        <pre className="sp-out">{bashOutData.tail || '（无输出）'}</pre>
                        <div className="dim sp-out-meta">
                          {bashOutData.running ? '运行中' : bashOutData.stopped ? '已停止' : `退出码 ${bashOutData.exitCode ?? '—'}`}
                          {' · '}输出 {bashOutData.outputBytes}B{bashOutData.truncated ? ' · 尾部窗口（超出已截除）' : ''}
                          {' · '}读取面已脱敏（K-FS-4）
                        </div>
                      </div>
                    )}
                    {taskRows.length === 0 && <div className="dim sp-empty">本轮暂无后台任务——bash_run / 子代理派生后将在此实时呈现</div>}
                  </div>
                )}
                {taskPanelExpanded && (
                  <div className="sp-foot">
                    后台任务 = agent 工具调用：派生 / 汇合 / 终止与 bash 启动 / 退出 / 停止均落审计链 ·
                    bash 经 M3 授权门（只读模式一律拒）· 子面白名单仅 fs_read · 停止 = 终止信号，子链 / 进程以 aborted 收口
                  </div>
                )}
              </div>
            )}
            </div>
            </div>
            {/* 0.26.0 批 C（C3）：会话内查找条——域 = 全量事件（消息正文 + 工具参数与结果）；Enter / Shift+Enter = n / N */}
            {findOpen && (
              <div className="find-bar" data-testid="find-bar" role="search">
                <input
                  className="mm-search"
                  autoFocus
                  placeholder="会话内查找（全量事件：消息正文 + 工具参数与结果）…"
                  value={findQuery}
                  onChange={(e) => {
                    setFindQuery(e.target.value)
                    setFindIdx(0)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      stepFind(e.shiftKey ? -1 : 1)
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      setFindOpen(false)
                    }
                  }}
                />
                <span className="dim" data-testid="find-count">
                  {findQuery.trim() === '' ? '' : findHits.length > 0 ? `${findIdx + 1}/${findHits.length}` : '无命中'}
                </span>
                <button className="btn" data-testid="find-prev" onClick={() => stepFind(-1)} title="上一个（Shift+Enter）">
                  ↑
                </button>
                <button className="btn" data-testid="find-next" onClick={() => stepFind(1)} title="下一个（Enter）">
                  ↓
                </button>
                <button className="btn" onClick={() => setFindOpen(false)} title="关闭查找（Esc）">
                  ✕
                </button>
                {findHits.length > 0 && findHits[Math.min(findIdx, findHits.length - 1)] && (
                  <span className="dim find-hit">
                    {findHits[Math.min(findIdx, findHits.length - 1)]!.label} · {findHits[Math.min(findIdx, findHits.length - 1)]!.snippet}
                  </span>
                )}
              </div>
            )}
            <div className="chat-scroll" ref={scrollRef} onScroll={onChatScroll}>
              {earlierTurns > 0 && (
                <div className="chat-load-earlier">
                  <button className="btn" data-testid="chat-load-earlier" onClick={loadEarlier} title={`向上补 ${CHAT_WINDOW_TURNS} 回合（视口里的内容不动）`}>
                    显示更早（还有 {earlierTurns} 回合）
                  </button>
                </div>
              )}
              {/* 0.25.0 批 B：消息流迁 ChatStream（Markdown 气泡 / 工具卡语义 / 分组 / 新内容分隔线 / 流式尾）；
                  秒表经 ChatTickContext——500ms 计时只进秒表组件，不重渲回合段 */}
              {/* 0.28：ChatStream key = 会话 id——切会话整棵聊天流重挂（工具组展开 / 思考块等逐行 UI 态按 seq 做键，
                  不同会话同 seq 的组会复用实例继承状态：S-prod 展开 g7 后切到 S-sentinel 其 g7 也是展开的） */}
              <ChatTickContext.Provider value={nowTick}>
                <RunProgressContext.Provider value={runProgressLive}>
                <ChatStream rows={flowRows} key={openId ?? ''} dividerIndex={dividerIndex} stream={stream} showThinking={showThinking} actions={streamActions} pendingAuthz={pendingAuthz} focus={focus} turnChanges={turnChanges} foldMode={sessionWindow.foldMode} collapseTiming={sessionWindow.collapseTiming} />
                </RunProgressContext.Provider>
              </ChatTickContext.Provider>
            </div>
            </div>
            {!follow.pinned && (
              <button className="jump-latest" data-testid="scroll-to-latest" onClick={jumpToLatest} title="回到链头并恢复自动跟随">
                ↓ 回到最新{unread > 0 ? `（${unread} 条新内容）` : ''}
              </button>
            )}
            {/* 0.24.0（ZS-1）：发送前确认条——队列处于暂停态时新消息的去向由用户定（入队并继续 / 先处置队列）。
                不做静默续跑（用户刚停止过）、不做静默清空（排队消息是用户发的——作废只能显式撤回） */}
            {queueConfirm !== null && (
              <div className="steer-banner queue-confirm" data-testid="send-queue-confirm" role="alert">
                队列中有 {queueBanner.count} 条已暂停的排队消息——发送「{queueConfirm.slice(0, 40)}
                {queueConfirm.length > 40 ? '…' : ''}」将排在它们之后。
                <button className="btn primary" data-testid="send-queue-confirm-resume" title="新消息入队尾 + 解除暂停：先按落链序跑完原排队消息，再跑这条" onClick={() => void confirmQueueSend()}>
                  入队并继续
                </button>
                <button className="btn" data-testid="send-queue-confirm-dismiss" title="不发送——文本回填输入框；先继续队列或逐条撤回排队消息" onClick={dismissQueueConfirm}>
                  先处置队列
                </button>
              </div>
            )}
            {/* 0.34.0 P1-7：Queue dock——宿主队列 + 本地待发独立停靠（编辑 / 撤回 / 移除 / 继续队列） */}
            <QueueDock
              entries={queuedEntries}
              local={heldQueue}
              paused={queueBanner.paused}
              onResume={() => void resumeQueue()}
              onRetract={(turnId) => void retractQueued(turnId)}
              onEdit={(turnId, text) => void editQueued(turnId, text)}
              onLocalRemove={(id) => {
                setHeldQueue((prev) => {
                  const next = prev.filter((x) => x.id !== id)
                  heldQueueRef.current = next
                  return next
                })
                setStatus('已移除本地待发消息（未落链）')
              }}
              onLocalEdit={(id, text) => {
                setHeldQueue((prev) => {
                  const next = prev.filter((x) => x.id !== id)
                  heldQueueRef.current = next
                  return next
                })
                setComposerText(text)
                setStatus('已把本地待发消息带回输入框（改完重新发送）')
              }}
            />
            {/* ── S5：输入区右下聚类 [上下文圆环][模型][发送]（原型 v0.5 同构，弹层向上） ── */}
            <div
              className={`chat-input${dragOver ? ' drag-over' : ''}`}
              onDragOver={(e) => {
                e.preventDefault() // 不放行 = 浏览器直接打开文件
                if (!dragOver) setDragOver(true)
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault()
                setDragOver(false)
                void attachDropped(filesFromList(e.dataTransfer?.files ?? null))
              }}
            >
              {/* 0.26.0 批 C（C5）：斜杠命令菜单——输入以 / 开头且无空格才武装；↑↓ 选、Enter 执行 */}
              {slashOpen && (
                <div className="ctx-pop slash-menu ctx-up" data-testid="slash-menu" role="listbox">
                  {slashCmds.map((c, i) => {
                    const blocked = c.id === 'compact' && !compactAvail.compactable
                    return (
                      <button
                        key={c.id}
                        className={`mm-pick${i === slashIdx ? ' sel' : ''}${blocked ? ' slash-blocked' : ''}`}
                        data-testid={`slash-item-${c.id}`}
                        aria-disabled={blocked ? 'true' : undefined}
                        title={blocked ? `${compactAvail.reason}——仍可执行，由内核 fail-visible 兜底说明` : undefined}
                        onMouseEnter={() => setSlashIdx(i)}
                        onClick={() => runSlash(c)}
                      >
                        <span className="mm-name">
                          <code className="mono">/{c.id}</code> {c.label}
                          {blocked && <small className="slash-blocked-tag">（不可用）</small>}
                        </span>
                        <small className="dim">{blocked ? compactAvail.reason : c.hint}</small>
                      </button>
                    )
                  })}
                </div>
              )}
              {/* T-24/T-25：已引用条 + 已附文件——并入输入卡顶部（与输入框同属一个拖拽面；✕ 撤销 = 补偿事件落链） */}
              {(activeRefs.length > 0 || attachments.length > 0 || composerRefs.length > 0 || attachQueue.length > 0) && (
                <div className="ref-chips">
                  {/* 0.34.0 P1-7：原子引用胶囊（quote / @文件 / @目录 / @会话）——发送时拼进引用块，点 ✕ 移除 */}
                  {composerRefs.map((r) => (
                    <span key={r.id} className={`ref-chip cref-chip cref-${r.kind}`} data-testid={`composer-ref-${r.kind}`} title={`${r.kind === 'quote' ? '引用选区' : r.kind === 'file' ? '@ 文件' : r.kind === 'dir' ? '@ 目录' : '@ 会话'}：${r.value.length > 200 ? r.value.slice(0, 200) + '…' : r.value}`}>
                      {r.kind === 'quote' ? '❝ ' : r.kind === 'file' ? '📄 ' : r.kind === 'dir' ? '📁 ' : '💬 '}
                      {r.label}
                      <button className="ref-x" data-testid={`composer-ref-remove-${r.kind}`} onClick={() => removeComposerRefById(r.id)} title="移除引用胶囊">
                        ✕
                      </button>
                    </span>
                  ))}
                  {/* 0.34.0 P1-7：附件登记队列（进度：排队 / 登记中 / 失败原因；发送等待队列清空） */}
                  {attachQueue.map((q) => (
                    <span key={q.id} className={`ref-chip attq-chip ${q.status}`} data-testid={`attach-queue-item-${q.status}`} title={q.error ?? `附件登记中：${q.path}`}>
                      {q.status === 'queued' ? '⏳ ' : q.status === 'adding' ? '⏫ ' : '⚠ '}
                      {q.name} {q.status === 'queued' ? '排队' : q.status === 'adding' ? '登记中…' : `失败：${q.error ?? ''}`}
                      {q.status === 'adding' && <span className="attq-bar" aria-hidden />}
                      <button
                        className="ref-x"
                        title={q.status === 'error' ? '重试登记' : '从队列移除'}
                        onClick={() => {
                          setAttachQueue((prev) => (q.status === 'error' ? prev.map((x) => (x.id === q.id ? { ...x, status: 'queued', error: undefined } : x)) : prev.filter((x) => x.id !== q.id)))
                        }}
                      >
                        {q.status === 'error' ? '↻' : '✕'}
                      </button>
                    </span>
                  ))}
                  {activeRefs.map((id) => (
                    <span key={id} className="ref-chip" title={capsById.get(id)?.spec.slice(0, 120)}>
                      ◆ {capsById.get(id)?.name ?? id}
                      {capsById.get(id)?.status === 'maintain' && <small>（维护中）</small>}
                      {capsById.get(id)?.status === 'retired' && <small>（已退役）</small>}
                      <button className="ref-x" onClick={() => void toggleRef(id)} title="撤销引用（remove 补偿事件落链）">
                        ✕
                      </button>
                    </span>
                  ))}
                  {attachments.map((a) => (
                    <span
                      key={a.path}
                      className={`ref-chip att-chip${a.mode === 'path-ref' ? ' att-ref' : ''}`}
                      title={`${a.path}（${a.mime} · ${a.size}B · ${a.mode === 'fulltext' ? '全文注入' : '路径登记，fs_read 按需读取'}）· 点击打开文件查看器`}
                      onClick={() => openFileViewer(a.path, 'attach')}
                    >
                      📎 {a.path.split(/[\\/]/).pop()}
                      {a.mode === 'path-ref' && <small>（按需读取）</small>}
                      <button
                        className="ref-x"
                        onClick={(e) => {
                          e.stopPropagation()
                          void detachFile(a.path)
                        }}
                        title="撤销附件（file/attach-remove 补偿事件落链）"
                      >
                        ✕
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <textarea
                ref={composerRef}
                rows={1}
                title="Enter 发送 · Shift+Enter 换行 · @ 引用技能 · / 命令 · 可拖入文件"
                placeholder={
                  attachPending
                    ? '附件登记中——队列清空后才能发送…'
                    : queueBanner.paused
                      ? '队列已暂停——发送的新消息将排在其后…'
                      : busy
                        ? deliveryMode === 'queue'
                          ? '本地排队：当前回合收口后自动发送（Queue dock 可编辑 / 移除）…'
                          : '引导发出：当前 turn 收口后按落链序续跑…'
                        : planMode
                          ? 'Plan 模式：描述任务，模型只输出计划供右栏审阅…'
                          : '给 Agent 布置任务…'
                }
                value={input}
                onChange={(e) => onInputChange(e.target.value)}
                onKeyDown={onComposerKeyDown}
                onCompositionStart={() => {
                  composingRef.current = true
                }}
                onCompositionEnd={() => {
                  composingRef.current = false
                }}
                onPaste={(e) => {
                  const files = e.clipboardData?.files
                  if (!files || files.length === 0) return // 纯文本粘贴照常
                  e.preventDefault()
                  void attachDropped(filesFromList(files))
                }}
              />
              <div className="composer-bar">
                <div className="input-tools">
                  {openId && (
                    <div className="cluster-item">
                      <button className="pill" onClick={() => void attachFiles()} title="添加附件（文本类 ≤200KB 全文注入；其余路径登记——fs_read 按需读取走授权门）">
                        📎 附件{attachments.length > 0 ? ` · ${attachments.length}` : ''}
                      </button>
                    </div>
                  )}
                  {openId && (
                    <div className="cluster-item">
                      <button
                        className={`pill plan-pill${planMode ? ' on' : ''}`}
                        data-testid="plan-toggle"
                        aria-pressed={planMode}
                        onClick={() => {
                          const next = !planMode
                          setPlanMode(next)
                          planArmedRef.current = null
                          setStatus(next ? 'Plan 模式已开：下一条消息要求只输出执行计划，回合收口后在右栏「计划」审阅（批准 / 修改意见 / 放弃）' : 'Plan 模式已关')
                        }}
                        title="Plan 模式（端侧会话级偏好）：开启后下一条消息要求模型先出计划、不直接修改；回复收口后在右栏计划页签审阅"
                      >
                        Plan·{planMode ? '开' : '关'}
                      </button>
                    </div>
                  )}
                  {openId && (
                    <div className="cluster-item">
                      <button
                        className={`pill delivery-pill ${deliveryMode}`}
                        data-testid="delivery-mode-toggle"
                        onClick={() => {
                          const next: DeliveryMode = deliveryMode === 'queue' ? 'steer' : 'queue'
                          setDeliveryModeState(next)
                          deliveryModeRef.current = next
                          writeDeliveryMode(kvStore(), next)
                          setStatus(`Enter 投递模式：${deliveryModeLabel(next)}——${next === 'queue' ? '忙时本地暂存，当前回合收口后自动发（Queue dock 可编辑/移除）' : '忙时立即入宿主队列（FIFO 续跑）'}`)
                        }}
                        title={`Enter 投递模式：${deliveryModeLabel(deliveryMode)}（点击切换 引导 ↔ 排队）——引导 = 忙时立即入宿主队列；排队 = 本地暂存待当前回合收口后自动发`}
                      >
                        投递·{deliveryModeLabel(deliveryMode)}
                      </button>
                    </div>
                  )}
                {openId && (
                  <div className="cluster-item" style={{ position: 'relative' }} data-pop-root>
                    <button
                      className="pill"
                      onClick={() => {
                        if (showCapMenu) { closeCapMenu(); return }
                        setMentionArmed(false)
                        setShowCapMenu(true)
                        setShowCtx(false)
                        setShowModelMenu(false)
                        setShowPolicy(false)
                      }}
                      title="引用能力（专家/技能/知识包——prompt 注入，选中即落链；输入 @ 亦可触发）"
                    >
                      ◆ 引用{activeRefs.length > 0 ? ` · ${activeRefs.length}` : ''}
                    </button>
                    {showCapMenu && (
                      <div className="ctx-pop cap-menu ctx-up">
                        <input
                          className="mm-search"
                          placeholder="搜索能力条目…"
                          value={capSearch}
                          autoFocus
                          onChange={(e) => setCapSearch(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') closeCapMenu()
                          }}
                        />
                        {filteredCaps.length === 0 && <div className="empty">无条目（能力库视图可新建）</div>}
                        {filteredCaps.map((c) => (
                          <button key={c.id} className="mm-pick" onClick={() => pickCap(c.id)}>
                            <span className="mm-check">{activeRefs.includes(c.id) ? '✓' : ''}</span>
                            <span className="mm-name">
                              {c.name}
                              {c.status !== 'active' && <small className={`cap-status cap-status-${c.status}`}>（{c.status === 'maintain' ? '维护中' : '已退役'}）</small>}
                            </span>
                            <small className="dim">{c.kind}</small>
                          </button>
                        ))}
                        {/* RW-2：wiki 页面段（显式引用——选中即落链；零自动召回） */}
                        {filteredWikiPages.length > 0 && (
                          <div className="mm-sec" style={{ borderTop: '1px solid var(--line, #2a2f3a)', marginTop: 6, paddingTop: 8, marginBottom: 4 }}>
                            <small className="dim">RepoWiki 页面（{selected?.name ?? ''} · 显式引用）</small>
                          </div>
                        )}
                        {filteredWikiPages.map((p) => (
                          <button key={'wiki:' + p.id} className="mm-pick" onClick={() => pickWiki(p.id)}>
                            <span className="mm-check">{activeWikiRefs.includes('wiki:' + p.id) ? '✓' : ''}</span>
                            <span className="mm-name">
                              <code className="mono">{p.id}</code> {p.title}
                            </span>
                            <small className="dim">wiki</small>
                          </button>
                        ))}
                        {/* 0.34.0 P1-7：@ 会话引用（端侧胶囊；不落链，发送时随正文带 @会话 行） */}
                        {mentionArmed && mentionSessions.length > 0 && (
                          <>
                            <div className="mm-sec" style={{ borderTop: '1px solid var(--line, #2a2f3a)', marginTop: 6, paddingTop: 8, marginBottom: 4 }}>
                              <small className="dim">会话（{selected?.name ?? ''} · @ 引用）</small>
                            </div>
                            {mentionSessions.map((s, i) => (
                              <button key={'ms:' + s.sessionId} className="mm-pick" data-testid={`mention-session-${i}`} onClick={() => pickSessionRef(s)}>
                                <span className="mm-check">💬</span>
                                <span className="mm-name">{s.title}</span>
                                <small className="dim">{s.eventCount} 事件</small>
                              </button>
                            ))}
                          </>
                        )}
                        {/* 0.34.0 P1-7：@ 文件 / 目录（Host 只读列举工作区；相对路径进胶囊） */}
                        {mentionArmed && mentionFiles.some((e) => e.kind === 'file') && (
                          <>
                            <div className="mm-sec" style={{ borderTop: '1px solid var(--line, #2a2f3a)', marginTop: 6, paddingTop: 8, marginBottom: 4 }}>
                              <small className="dim">文件（工作区 · @ 引用）</small>
                            </div>
                            {mentionFiles.filter((e) => e.kind === 'file').slice(0, 6).map((f, i) => (
                              <button key={'mf:' + f.path} className="mm-pick" data-testid={`mention-file-${i}`} onClick={() => pickFileRef('file', f.path)}>
                                <span className="mm-check">📄</span>
                                <span className="mm-name"><code className="mono">{f.path}</code></span>
                                <small className="dim">文件</small>
                              </button>
                            ))}
                          </>
                        )}
                        {mentionArmed && mentionFiles.some((e) => e.kind === 'dir') && (
                          <>
                            <div className="mm-sec" style={{ borderTop: '1px solid var(--line, #2a2f3a)', marginTop: 6, paddingTop: 8, marginBottom: 4 }}>
                              <small className="dim">目录（工作区 · @ 引用）</small>
                            </div>
                            {mentionFiles.filter((e) => e.kind === 'dir').slice(0, 4).map((d, i) => (
                              <button key={'md:' + d.path} className="mm-pick" data-testid={`mention-dir-${i}`} onClick={() => pickFileRef('dir', d.path)}>
                                <span className="mm-check">📁</span>
                                <span className="mm-name"><code className="mono">{d.path}/</code></span>
                                <small className="dim">目录</small>
                              </button>
                            ))}
                          </>
                        )}
                        <div className="mm-sec" style={{ borderTop: '1px solid var(--line, #2a2f3a)', marginTop: 6, paddingTop: 8 }}>
                          引用 = prompt 注入（不装载代码）· 撤销 = 补偿事件落链
                        </div>
                      </div>
                    )}
                  </div>
                )}
                {openId && (
                  <div className="cluster-item">
                    <button
                      className={`pill mem-pill${memoryInjectOn ? '' : ' off'}`}
                      onClick={toggleMemoryInject}
                      title="会话级记忆注入开关（端侧偏好，不落链）——注入发生在会话首轮，须在首条消息前设定"
                    >
                      记忆·{memoryInjectOn ? '开' : '关'}
                    </button>
                  </div>
                )}
                </div>
                <div className="input-cluster">
                <div className="cluster-item" data-pop-root>
                  <button
                    className={`pill ctx-chip${pct != null && pct > 92 ? ' hot' : ''}`}
                    onClick={() => {
                      const next = !showCtx
                      setShowCtx(next)
                      if (next) { setShowModelMenu(false); setShowPolicy(false); closeCapMenu() }
                    }}
                    title={
                      contextWindow
                        ? `上下文容量 ${Math.round(pct ?? 0)}%——最近请求 ${fmtTok(lastUsed)} / 窗口 ${Math.round(contextWindow / 1000)}k · 自动压缩阈值 ${COMPACTION_THRESHOLD_PCT}%（点击看明细）`
                        : `上下文用量 ${fmtTok(lastUsed)}（窗口未声明——声明后显示百分比，D-C5；点击看明细）`
                    }
                  >
                    <svg viewBox="0 0 36 36" width="14" height="14" aria-hidden="true">
                      <circle cx="18" cy="18" r="15.5" fill="none" stroke="var(--line, #2a2f3a)" strokeWidth="5" />
                      {pct != null && (
                        <circle
                          cx="18"
                          cy="18"
                          r="15.5"
                          fill="none"
                          stroke={pctColor}
                          strokeWidth="5"
                          strokeLinecap="round"
                          strokeDasharray={`${(pct / 100) * 97.4} 97.4`}
                          transform="rotate(-90 18 18)"
                        />
                      )}
                    </svg>
                    <span className="mono ctx-chip-num" style={pct != null ? { color: pctColor } : undefined}>
                      {pct != null ? Math.round(pct) + '%' : lastUsed > 0 ? fmtTok(lastUsed) : '—'}
                    </span>
                  </button>
                </div>
                <div className="cluster-item" style={{ position: 'relative' }} data-pop-root>
                  <button
                    className="pill model-chip"
                    onClick={() => {
                      const next = !showModelMenu
                      setShowModelMenu(next)
                      if (next) { setShowCtx(false); setShowPolicy(false); closeCapMenu() }
                    }}
                    title={`模型选择与参数（会话级，model/set 落链）——当前 ${sessionModel ?? '未配置'}${sessionReasoning && sessionReasoning !== 'off' ? ` · 思考程度 ${sessionReasoning}` : ''}`}
                  >
                    <span className="model-chip-name">{sessionModel ?? '未配置'}</span>
                    {sessionReasoning && sessionReasoning !== 'off' && <span className="model-chip-effort">{sessionReasoning}</span>}
                    <span className="model-chip-caret">▾</span>
                  </button>
                  {showModelMenu && (
                    <div className="ctx-pop model-menu ctx-up">
                      <input
                        className="mm-search"
                        placeholder="搜索模型…"
                        value={modelSearch}
                        autoFocus
                        onChange={(e) => setModelSearch(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && allOptions.length > 0) void switchModel(allOptions[0]!.id, windowSel ?? allOptions[0]!.contextWindow ?? undefined)
                          if (e.key === 'Escape') setShowModelMenu(false)
                        }}
                      />
                      {defaultModel && <div className="mm-default">★ 默认：{defaultModel}{defaultModelValid ? '' : '（不在当前模型选项——未应用，点 ☆ 取消或换选有效模型设默认）'}（端侧偏好，不落链）</div>}
                      {groups.map((g) => (
                        <div key={g} className="mm-group">
                          <div className="mm-sec">{g}</div>
                          {allOptions
                            .filter((o) => o.group === g)
                            .map((o) => (
                              <div key={o.id} className={`mm-item${sessionModel === o.id ? ' sel' : ''}`}>
                                <button
                                  className="mm-star"
                                  title="设为默认模型（端侧偏好，不落审计链）"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setDefaultModel(defaultModel === o.id ? null : o.id)
                                  }}
                                >
                                  {defaultModel === o.id ? '★' : '☆'}
                                </button>
                                <button className="mm-pick" onClick={() => void switchModel(o.id, windowSel ?? o.contextWindow ?? undefined)} title={o.contextWindow ? `选中即声明窗口 ${Math.round(o.contextWindow / 1000)}k（ctx 百分比 + 压缩 token 阈值真值）` : undefined}>
                                  <span className="mm-check">{sessionModel === o.id ? '✓' : ''}</span>
                                  <span className="mm-name">{o.id}</span>
                                  <small className="dim">
                                    {o.contextWindow ? Math.round(o.contextWindow / 1000) + 'k' : ''}
                                    {o.thinking === 'model-level' ? ' · 思考绑定模型' : o.thinking === 'none' ? ' · 非思考档' : ''}
                                  </small>
                                </button>
                              </div>
                            ))}
                        </div>
                      ))}
                      {allOptions.length === 0 && <div className="empty">无匹配模型</div>}
                      <div className="mm-sec" style={{ borderTop: '1px solid var(--line, #2a2f3a)', marginTop: 6, paddingTop: 8 }}>思考程度（reasoning_effort，关 = 不下发）</div>
                      <div className="mm-row">
                        {(['off', 'low', 'medium', 'high'] as const).map((e) => {
                          // 思考档位护栏：被拦的档 disabled + tooltip 指路（anthropic 才有数值面；其余 adapter 无条目）
                          const level = e === 'off' ? undefined : reasoningLimits?.levels.find((l) => l.effort === e)
                          return (
                            <button
                              key={e}
                              className={'btn' + (sessionReasoning === e ? ' primary' : '')}
                              disabled={level ? !level.ok : false}
                              title={level ? (level.ok ? `budget_tokens ${level.budgetTokens} · max_tokens ${level.maxTokens ?? '不下发'}` : level.reason) : undefined}
                              onClick={() => void switchReasoning(e)}
                            >
                              {e === 'off' ? '关' : e}
                            </button>
                          )
                        })}
                      </div>
                      {reasoningLimits?.adapterId === 'anthropic' && (
                        <div className="mm-default">
                          {reasoningLimits.configuredMaxTokens !== null
                            ? `max_tokens ${reasoningLimits.configuredMaxTokens}（car.config llm.maxTokens 显式——各档原样下发）`
                            : `max_tokens 缺省随档：${reasoningLimits.levels.map((l) => `${l.effort} ${l.maxTokens}`).join(' · ')}（car.config llm.maxTokens 键缺席；low 档为内核缺省）`}
                        </div>
                      )}
                      {blockedHint(reasoningLimits) && <div className="mm-default">{blockedHint(reasoningLimits)}</div>}
                      <div className="mm-sec">上下文窗口声明（D-C5：无值不显示百分比）</div>
                      <div className="mm-row">
                        {(
                          [
                            [null, '跟随'],
                            [32000, '32k'],
                            [64000, '64k'],
                            [128000, '128k'],
                            [256000, '256k'],
                          ] as const
                        ).map(([v, label]) => (
                          <button
                            key={String(v)}
                            className={'btn' + (windowSel === v ? ' primary' : '')}
                            onClick={() => {
                              setWindowSel(v as number | null)
                              if (selected && openId && sessionModel) void window.car.setSessionModel(selected.id, openId, sessionModel, v as number | undefined, reasoningCarry())
                              if (v != null) setContextWindow(v as number)
                            }}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                      <div className="mm-sec">自动压缩（阈值在 car.config llm.compaction；缺省关）</div>
                      <button className="btn" onClick={() => void compactSession()}>立即压缩（context/compact 落链）</button>
                    </div>
                  )}
                </div>
                {busy ? (
                  <>
                    <button className="btn danger" onClick={() => void stop()} title="中断当前 turn 并暂停队列（排队消息留链不丢——可【继续队列】或逐条【撤回】【编辑】；不再自动续跑）">
                      ■ 停止
                    </button>
                    <button className="btn primary send-steer" disabled={!input.trim() || attachPending} onClick={() => void send()} title={attachPending ? '附件登记中——队列清空后才能发送' : deliveryMode === 'queue' ? '本地排队（当前回合收口后自动发送）' : '引导发出（不打断当前 turn——收口后 FIFO 续跑）'}>
                      {deliveryMode === 'queue' ? '排队' : '↣ 引导'}
                    </button>
                  </>
                ) : (
                  <button className="btn primary" disabled={!input.trim() || attachPending} onClick={() => void send()} title={attachPending ? '附件登记中——队列清空后才能发送（凭证齐备才落链）' : undefined}>
                    发送
                  </button>
                )}
                </div>
              </div>
            </div>
          </section>
          {/* 0.33.0 会话窗口 P0-3：右栏统一停靠面——产出 / 变更 / 文件预览 / diff / 谱系 / 子链（多 tab · 全屏 · 按会话持久化） */}
          {dockVisible && (
            <RightDock
              state={dock}
              onActivate={(id) => commitDock((prev) => activateDockTab(prev, id))}
              onCloseTab={closeDockTabById}
              onToggleFullscreen={() => commitDock((prev) => toggleDockFullscreen(prev))}
              widthPx={shell.dockMode === 'push' ? shell.dockWidthPx : undefined}
              forceFullscreen={shell.dockMode === 'fullscreen'}
              spaceShort={shell.spaceShort}
              onResizeStart={startDockResize}
            >
              {activeDockTab?.kind === 'produced' && (
                <ProducedPane
                  workspaceId={selected.id}
                  sessionId={openId}
                  files={generatedFiles}
                  blocks={producedBlocks}
                  activePath={producedActive}
                  onActivate={(p) => {
                    setProducedBlocks((prev) => (prev.includes(p) ? prev : [...prev, p]))
                    setProducedActive(p)
                  }}
                  onRemove={(p) => {
                    const next = producedBlocks.filter((x) => x !== p)
                    setProducedBlocks(next)
                    if (producedActive === p) setProducedActive(next[next.length - 1] ?? null)
                  }}
                  onRemoveAll={() => {
                    setProducedBlocks([])
                    setProducedActive(null)
                  }}
                  onClose={() => setProducedOpen(false)}
                  onLocate={locateInFilePanel}
                />
              )}
              {activeDockTab?.kind === 'changes' && (
                <SessionChangesModal
                  embedded
                  workspaceId={selected.id}
                  changes={fileChanges}
                  onOpen={(seq) => openDiff(seq)}
                  onClose={() => setChangesOpen(false)}
                  onLocate={locateInFilePanel}
                />
              )}
              {activeDockTab?.kind === 'files' && (
                <WorkspaceFilePanel
                  workspaceId={selected.id}
                  workspaceRoot={selected.path}
                  changedPaths={changedPathSet}
                  onPreview={openFilePreview}
                  onReference={referenceToComposer}
                  onOpenSystem={(abs) => { void window.car.fileShellOpen(abs, 'system') }}
                  onOpenChanges={() => setChangesOpen(true)}
                  refreshSignal={fileChanges.length}
                  locatePath={fileLocate?.path ?? null}
                  locateSignal={fileLocate?.signal ?? 0}
                />
              )}
              {activeDockTab?.kind === 'lineage' && (
                <div className="right-dock-lineage" data-testid="right-dock-lineage">
                  <LineagePanel
                    sessions={sessions}
                    currentId={openId}
                    onClose={() => setShowLineage(false)}
                    onJump={(sid) => {
                      setShowLineage(false)
                      if (selected) void openSessionById(selected, sid)
                    }}
                  />
                </div>
              )}
              {activeDockTab?.kind === 'file' && viewer && (
                <FileViewer target={viewer} onClose={() => setViewer(null)} onRestored={onFileRestored} embedded />
              )}
              {/* 0.34.0 P1-9：Plan 模式右栏计划审阅（批准并执行 / 修改意见 / 放弃） */}
              {activeDockTab?.kind === 'plan' && planDoc && (
                <PlanPane
                  doc={planDoc}
                  busy={busy}
                  onApprove={() => void approvePlan()}
                  onRevise={(note) => void revisePlan(note)}
                  onDismiss={dismissPlan}
                />
              )}
              {activeDockTab?.kind === 'plan' && !planDoc && (
                <div className="rd-loading dim" data-testid="plan-empty">
                  暂无计划——打开输入区「Plan」开关后发送消息，模型输出计划后会在此右栏审阅
                </div>
              )}
              {activeDockTab?.kind === 'subchain' &&
                (chainView && chainView.childId === activeDockTab.childId ? (
                  <ChainView
                    embedded
                    state={chainView}
                    items={chainItems}
                    parentSessionId={chainView.parentSessionId ?? ''}
                    statusLine={chainStatusLine(chainView)}
                    showThinking={showThinking}
                    onFollowChange={setChainFollowNow}
                    onClose={closeChainView}
                    onRefresh={() => void openChainView(chainView.workspaceId, chainView.parentSessionId ?? '', chainView.childId)}
                    onOpenAudit={() => {
                      setAuditFocus(chainView.childId)
                      setView('audit')
                      closeChainView()
                    }}
                  />
                ) : (
                  <div className="rd-loading dim" data-testid="subchain-loading">
                    子链视图载入中…
                  </div>
                ))}
            </RightDock>
          )}
          </div>
        ) : (
          /* 0.33.0 会话窗口 P0-4：空会话 Hero——工作区选择 + 策略 / 模型提示 + Composer（发送即建会话 + 落链首条消息） */
          <EmptySessionHero
            workspaces={workspaces}
            initialWsId={selected?.id ?? null}
            policyLabel={policy === 'default' ? '默认安全' : policy === 'session' ? '会话内放行' : '只读模式'}
            modelLabel={sessionModel ?? '默认模型'}
            onSend={(ws, text) => newSession(ws, text)}
            sessionsByWs={sessionsByWs}
            pendingCountOf={pendingCountOf}
            onOpenSession={(ws, sessionId) => void openSessionById(ws, sessionId)}
            onOpenView={(v) => setView(v as typeof view)}
            onStartWithFile={(ws, rel) => void startWithFile(ws, rel)}
          />
        )}
      </main>
      {/* 0.34.0 P1-9：运行中会话归档 → 「停止并归档」确认对话框 */}
      {archiveStop && (
        <div className="archive-stop-mask" data-testid="archive-stop-dialog-mask" onClick={() => setArchiveStop(null)}>
          <div className="archive-stop" data-testid="archive-stop-dialog" role="dialog" aria-modal="true" aria-label="停止并归档" onClick={(e) => e.stopPropagation()}>
            <b className="as-title">会话正在运行——停止并归档？</b>
            <div className="as-line">会话「{archiveStop.s.title}」当前仍在进行：</div>
            <ul className="as-facts">
              {archiveStop.activeTurnId && <li>运行中回合：<code className="mono">{archiveStop.activeTurnId}</code></li>}
              {archiveStop.queueCount > 0 && <li>排队消息：{archiveStop.queueCount} 条（停止后不再续跑，留链可审计）</li>}
              {archiveStop.authzCount > 0 && <li>待批授权：{archiveStop.authzCount} 项（随回合停止收口）</li>}
              {archiveStop.askCount > 0 && <li>待答提问：{archiveStop.askCount} 张（按未答收口）</li>}
            </ul>
            <div className="as-note dim">归档后主列表隐藏（归档区可见；端侧列表态，不落链）。停止回合可能留下 interrupted 收口记录，原文不丢失。</div>
            <div className="as-actions">
              <button className="btn danger" data-testid="archive-stop-confirm" onClick={() => void confirmArchiveStop()}>
                停止并归档
              </button>
              <button className="btn" data-testid="archive-stop-cancel" onClick={() => setArchiveStop(null)}>
                取消（继续运行）
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
