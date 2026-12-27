/**
 * 0.25.0 批 B（ZS-5 / ZS-17②）：聊天流行模型——ToolCard / ChatItem 类型面。
 *
 * App.tsx `buildChatItems` 的产出契约（投影本体留在 App.tsx——zb24-3 / zb25-1 静态门钉其调用行与
 * 「最近一张同 id 卡」登记）；本文件零运行时依赖，供 ChatStream / chat-flow / tool-rows 共用。
 *
 * 口径：
 *  - 每个渲染项带链 `seq`（0.25.0 起 React key = 种类前缀 + seq——数组下标在插入 / 窗口化下会串键）；
 *  - 工具卡是链上事实的投影：`running` 只由「无结果 + 所属回合 = 运行时快照的运行回合」判定
 *    （steer 插队的 user 事件带独立 turnId，「回合未收口」不能当执行中的证据）；
 *  - bash_run 工具即刻返回（后台任务已启动），退出事实随 `bash/exit` 叙事后到——`bgExit`。
 */

import type { CheckpointFact, ContFact, RunHead } from './run-progress.ts'

/** bash/exit 叙事投影（后台任务退出事实） */
export interface BashExitFact {
  /** bash/exit 叙事的链 seq */
  seq: number
  /** 信号终止 / 收割 = null */
  exitCode: number | null
  /** 叙事 durationMs（未带 = null） */
  durationMs: number | null
  /** 手动停止 / 被收割——不是失败 */
  stopped: boolean
}

export interface ToolCard {
  callId: string
  tool: string
  /** 原始参数对象（按工具分派摘要的数据源；非对象 = null） */
  args: Record<string, unknown> | null
  argsPreview: string
  /** T-FV：fs_* 工具的原始 path 参数（可点开文件查看器——相对路径由调用方按工作区 root 解析） */
  argsPath?: string
  authz: 'granted' | 'denied' | null
  /**
   * 人工批准（授权决策 APPROVED · decidedBy=user——「批准本次」/「本次会话内始终允许」；策略直判 / 会话级
   * 授权命中不算）。0.25.0（2026-12-13 裁决）：含它的工具段保持展开到回合结束——用户刚批准的命令和
   * 退出码不得随即被折进组头（`bash_run` 启动即返回，成组后 6~20ms 内就会收起）。
   */
  userApproved?: true
  /**
   * 0.37.0（清单 F2 b）：授权拒绝的原因（链上授权留痕的 meta.reason——取紧邻其前的决策；卡上可展开）。
   * 无原因事实（旧链 / 重放片段）或缺键 = 卡维持旧的固定文案「授权拒绝（authorization-denied）」
   */
  authzReason?: string
  result: string | null
  error: string | null
  /** toolCall 事件的链 seq / 所属回合 / 落链时刻（秒表起点） */
  seq: number
  turnId: string
  callTs: number
  /** 无结果且所属回合 = 运行中回合（含等待授权——授权卡另有徽标） */
  running: boolean
  /** 恢复层补记（payload.recovered）——结果不明：非成功非失败 */
  recovered?: true
  /** ask_user 回执摘要（作答明细在审计页 / 提问卡留痕） */
  ask?: { answered: boolean; count: number }
  /** bash_run 后台任务 id（工具结果携带）与退出事实 */
  bgTaskId?: string
  bgExit?: BashExitFact
  /**
   * 0.30.0 批 E（ZS-16）：fs_write / fs_delete 成功结果的变更锚（seq = toolResult 链 seq——
   * 「查看变更」入口 → file:diff / file:restore 的入参）；写失败 / 被拒的卡无此键
   */
  change?: { seq: number; kind: 'create' | 'modify' | 'delete' }
}

/** 0.26.0 批 D（P1）：压缩叙事分隔条事实（payload 取数；老链缺字段为 null，展示层退化旧文案） */
export interface CompactFact {
  turns: number | null
  events: number | null
  upTo: number | null
  summary: string
  /** CR-5b（内核 1.29 K-2）：回合内压缩（mode='in-turn'）——按步保护；缺省压缩 / 老链无此键 */
  inTurn?: { turnId: string; compactedSteps: number | null }
  /** K-5（内核 1.30）：本次压缩合并（取代）了几份前序摘要（payload.supersedes 长度）；无键 / 空 = 不注明 */
  merged?: number
}

/** 0.24.0（ZS-3）：失败块动作钮数据源（仅 error 收口行——继续 / 重发为新回合 / 复制成因） */
export interface FailActions {
  retry: { turnId: string; seq: number; text: string }
  causeText: string | null
}

export type ChatItem =
  | {
      kind: 'msg'
      seq: number
      role: 'user' | 'agent'
      text: string
      pending?: boolean
      turnId?: string
      retracted?: boolean
      /**
       * CR-2（设计 §6.11 R2）：续轮 user 事件（meta.source = continuation）——渲染为 Run 段内细分隔线，不出
       * 用户气泡、不进问题地图。旧链续段无 meta → 无此键，照常出气泡。
       */
      cont?: ContFact
      /** CR-2（R1）：多轮 Run 的段头——挂在 Run 首轮首条 user 行上；实时值取运行时快照 */
      runHead?: RunHead
    }
  | { kind: 'tool'; seq: number; card: ToolCard }
  | {
      kind: 'line'
      seq: number
      tone: 'dim' | 'ok' | 'warn'
      text: string
      subagentLink?: string
      auditJump?: true
      turnFailed?: true
      failActions?: FailActions
      /**
       * 策略自动放行的授权决策叙事（APPROVED · decidedBy=policy——规则直判 / 会话内放行，无逐次人工决策）：
       * 并入所在工具段、随组折叠。人工 / 超时 / 拒绝的决策行不带标——留在段外照常可见（也照常打断相邻性）。
       */
      autoAuthz?: true
      /** 0.26.0 批 D（P1）：历史压缩叙事行——可展开分隔条（端侧展开态，不落链） */
      compact?: CompactFact
      /** CR-2（R3）：检查点行 / Run 收口行的事实（CR-1 形态叙事；旧叙事无此键走旧文案） */
      checkpoint?: CheckpointFact
      /** CR-3（§6.8）：收尾行的事实（收尾叙事） */
      wrapup?: CheckpointFact
      /** CR-3（R9）：止损行的事实——旧链止损叙事（无 runId / progress）无此键，走旧文案、无动作条 */
      stop?: StopFact
    }
  /** 思考块（开关 ON 态——按响应轮分段；durationMs = 本轮耗时，null = 不可得） */
  | { kind: 'think'; seq: number; turnId: string; text: string; chars: number; blocks: number; durationMs: number | null }

/** CR-3（R9）止损事实：止损叙事 + 链尾判定（动作条只挂链尾——其后有新消息 = 用户已接手） */
export interface StopFact extends CheckpointFact {
  atTail: boolean
}

export type MsgItem = Extract<ChatItem, { kind: 'msg' }>
export type UserMsgItem = Extract<ChatItem, { kind: 'msg' }> & { role: 'user'; turnId: string }
export type LineItem = Extract<ChatItem, { kind: 'line' }>
export type ThinkItem = Extract<ChatItem, { kind: 'think' }>
export type ToolItem = Extract<ChatItem, { kind: 'tool' }>
