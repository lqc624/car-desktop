/**
 * 0.25.0 批 B（ZS-5）：工具卡语义化——纯函数面（node 可测）。
 *
 *  - toolArgSummary：参数摘要按工具分派（bash = 命令原文 / fs = 路径 / 计数文案 / 子代理任务 + 类型徽标 /
 *    浏览器动作 + 域名 / 其余 = 键名清单）。摘要不外显的东西：fs_write 全文、browser 输入值、run_code 代码体
 *    ——全文在链上，卡的「参数」钮按需展开 JSON；
 *  - toolVerb：标题动词化（进行时 / 完成时 / 失败 / 被拒 / 未派发 / 结果不明），未知工具回退「调用」；
 *  - toolLifecycle：生命周期判定（等待授权 → 执行中 → 成功 / 失败 / 授权拒绝 / 未派发 / 恢复补记 /
 *    结果未落链）——全部读链上事实（card 字段）与在途授权集，零散落推断；
 *  - toolCategory / toolNeedsAttention：分组摘要的计数口径与「折叠时永不吞」口径。
 *
 * 渲染提示面纪律（1.19.0 延续）：不落链、不持久；工具事实本体 = 链上 toolCall / toolResult / bash 叙事。
 */
// 相对导入带 .ts 后缀：本模块被 node（--experimental-transform-types）直接装载做行为测试——运行时导入无后缀解析不了
import { formatDuration } from './task-rows.ts'
import type { ToolCard } from './chat-items'

// ────────────── 参数摘要 ──────────────

export type ArgSummary =
  | { kind: 'command'; text: string; lines: number }
  | { kind: 'path'; text: string }
  | { kind: 'count'; text: string }
  | { kind: 'task'; text: string; badge: string }
  | { kind: 'action'; text: string; detail?: string }
  | { kind: 'keys'; text: string }
  | { kind: 'none'; text: string }

const KEY_LIMIT = 6
const TASK_MAX_CHARS = 120
const clip = (text: string, max: number): string => (text.length > max ? text.slice(0, max - 1) + '…' : text)

const keysText = (obj: Record<string, unknown>): string => {
  const keys = Object.keys(obj)
  if (keys.length === 0) return '（无参数）'
  return keys.length > KEY_LIMIT ? `键：${keys.slice(0, KEY_LIMIT).join(', ')} …` : `键：${keys.join(', ')}`
}

/** 代码块语言式「域名」：仅 http(s) URL 取 host；其余不解析（不抛、不外显原文） */
function hostOf(url: string): string | null {
  try {
    const u = new URL(url)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.host : null
  } catch {
    return null
  }
}

export function toolArgSummary(tool: string, args: unknown): ArgSummary {
  const obj = args !== null && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : null
  if (tool === 'bash_run') {
    const cmd = obj?.['command']
    if (typeof cmd !== 'string' || !cmd.trim()) return { kind: 'command', text: '（无命令）', lines: 1 }
    return { kind: 'command', text: cmd, lines: cmd.split(/\r\n|\r|\n/).length }
  }
  const path = obj?.['path']
  if (typeof path === 'string' && (tool === 'fs_read' || tool === 'fs_write' || tool === 'fs_delete')) return { kind: 'path', text: path }
  if (tool === 'todo_write') {
    const todos = obj?.['todos']
    return { kind: 'count', text: `待办清单全量覆写（${Array.isArray(todos) ? todos.length : 0} 项）` }
  }
  if (tool === 'ask_user') {
    const questions = obj?.['questions']
    return { kind: 'count', text: `提问 ${Array.isArray(questions) ? questions.length : 0} 问（等待作答）` }
  }
  if (tool === 'subagent_spawn') {
    const task = obj?.['task']
    const type = obj?.['type']
    const badge = type === 'ptc' || type === 'visual' || type === 'readonly' ? type : 'readonly'
    return { kind: 'task', text: typeof task === 'string' ? clip(task.trim() || '（无任务描述）', TASK_MAX_CHARS) : '（无任务描述）', badge }
  }
  if (tool === 'subagent_join' || tool === 'subagent_kill') {
    const id = obj?.['id']
    return { kind: 'task', text: typeof id === 'string' ? id : '?', badge: tool === 'subagent_join' ? '汇合' : '终止' }
  }
  // 2026-12-20 长任务实战缺口二·三：bash_output（后台任务输出回读）/ subagent_read（子链文本分页回读）
  if (tool === 'bash_output') {
    const id = obj?.['taskId']
    return { kind: 'task', text: typeof id === 'string' ? id : '?', badge: '回读' }
  }
  if (tool === 'subagent_read') {
    const id = obj?.['id']
    const offset = obj?.['offsetChars']
    return { kind: 'task', text: typeof id === 'string' ? id : '?', badge: typeof offset === 'number' && offset > 0 ? `读链@${offset}` : '读链' }
  }
  if (tool === 'browser_open') {
    const url = obj?.['url']
    const host = typeof url === 'string' ? hostOf(url) : null
    return host === null ? { kind: 'action', text: '打开页面' } : { kind: 'action', text: `打开 ${host}`, detail: url as string }
  }
  if (tool === 'browser_act') {
    const action = obj?.['action']
    const target = [obj?.['selector'], obj?.['text']].find((x) => typeof x === 'string' && x.length > 0)
    const a = typeof action === 'string' && action ? action : '?'
    return { kind: 'action', text: target !== undefined ? `操作 ${a} · ${clip(target as string, 60)}` : `操作 ${a}` }
  }
  if (tool === 'browser_read') return { kind: 'action', text: '读取页面' }
  if (tool === 'browser_shot') return { kind: 'action', text: '页面截图' }
  if (obj === null) return { kind: 'none', text: '（无参数）' }
  return { kind: obj && Object.keys(obj).length > 0 ? 'keys' : 'none', text: keysText(obj) }
}

// ────────────── 标题动词 ──────────────

export const ToolPhase = {
  authz: 'authz',
  running: 'running',
  done: 'done',
  failed: 'failed',
  denied: 'denied',
  aborted: 'aborted',
  recovered: 'recovered',
  missing: 'missing',
} as const
export type ToolPhase = (typeof ToolPhase)[keyof typeof ToolPhase]

type VerbForms = { run: string; done: string; noun: string }

/** 工具 → 动词表（run = 进行时 / done = 完成时 / noun = 其它态的名词） */
const VERBS: Array<[RegExp, VerbForms]> = [
  [/^fs_read$|^fileviewer_get_view$/, { run: '读取中', done: '已读取', noun: '读取' }],
  [/^fs_write$/, { run: '写入中', done: '已写入', noun: '写入' }],
  [/^fs_delete$/, { run: '删除中', done: '已删除', noun: '删除' }],
  [/^bash_run$/, { run: '执行中', done: '已启动', noun: '执行' }],
  [/^bash_output$/, { run: '回读输出中', done: '已回读输出', noun: '输出回读' }],
  [/^run_code$/, { run: '执行中', done: '已执行', noun: '执行' }],
  [/^subagent_spawn$/, { run: '派生中', done: '已派生', noun: '派生' }],
  [/^subagent_join$/, { run: '等待汇合', done: '已汇合', noun: '汇合' }],
  [/^subagent_kill$/, { run: '终止中', done: '已终止', noun: '终止' }],
  [/^subagent_read$/, { run: '读取子链中', done: '已读子链', noun: '子链读取' }],
  [/^todo_write$/, { run: '更新待办中', done: '待办已更新', noun: '待办更新' }],
  [/^ask_user$/, { run: '等待作答', done: '已作答', noun: '提问' }],
  [/^browser_open$/, { run: '打开中', done: '已打开', noun: '打开' }],
  [/^browser_act$/, { run: '操作中', done: '已操作', noun: '操作' }],
  [/^browser_shot$/, { run: '截图中', done: '已截图', noun: '截图' }],
  [/^browser_read$/, { run: '读取中', done: '已读取', noun: '读取' }],
]
const VERB_DEFAULT: VerbForms = { run: '调用中', done: '已调用', noun: '调用' }

export function toolVerb(tool: string, phase: 'running' | 'authz' | 'done' | 'failed' | 'denied' | 'aborted' | 'recovered' | 'missing'): string {
  const forms = VERBS.find(([re]) => re.test(tool))?.[1] ?? VERB_DEFAULT
  if (phase === 'running' || phase === 'authz') return forms.run
  if (phase === 'done') return forms.done
  if (phase === 'failed') return `${forms.noun}失败`
  if (phase === 'denied') return `${forms.noun}被拒`
  if (phase === 'aborted') return `${forms.noun}未派发`
  if (phase === 'recovered') return `${forms.noun}结果不明`
  return `${forms.noun}结果未落链`
}

// ────────────── 生命周期 ──────────────

export interface ToolLifecycle {
  phase: ToolPhase
  title: string
  badge: string | null
  /** 事实行（后台运行中 / exit=N · 耗时 / 已停止）；失败 / 恢复补记恒 null——错误文本只由卡体 err-line 出一次（ZS-5g） */
  detail: string | null
  needsAttention: boolean
}

const ABORTED_ERROR = 'aborted-before-dispatch'

/** ask_user 回执：card.ask（buildChatItems 投影）为准 */
const askAnswered = (card: ToolCard): boolean | null => card.ask?.answered ?? null

export function toolLifecycle(card: ToolCard, opts: { authzWaiting: boolean }): ToolLifecycle {
  if (card.authz === 'denied') {
    return { phase: 'denied', title: toolVerb(card.tool, 'denied'), badge: '授权拒绝', detail: null, needsAttention: true }
  }
  if (card.recovered === true) {
    return { phase: 'recovered', title: toolVerb(card.tool, 'recovered'), badge: '恢复补记', detail: null, needsAttention: true }
  }
  if (card.error === ABORTED_ERROR) {
    return { phase: 'aborted', title: toolVerb(card.tool, 'aborted'), badge: '未派发', detail: null, needsAttention: true }
  }
  if (typeof card.error === 'string' && card.error.length > 0) {
    return { phase: 'failed', title: toolVerb(card.tool, 'failed'), badge: '失败', detail: null, needsAttention: true }
  }
  if (card.running) {
    return opts.authzWaiting
      ? { phase: 'authz', title: toolVerb(card.tool, 'authz'), badge: '等待授权', detail: null, needsAttention: false }
      : { phase: 'running', title: toolVerb(card.tool, 'running'), badge: null, detail: null, needsAttention: false }
  }
  if (card.result !== null) {
    if (card.tool === 'bash_run') {
      const exit = card.bgExit
      if (!exit) return { phase: 'done', title: '已启动', badge: null, detail: '后台运行中', needsAttention: false }
      const dur = formatDuration(exit.durationMs ?? NaN)
      if (exit.stopped) return { phase: 'done', title: '已停止', badge: '已停止', detail: `已停止 · ${dur}`, needsAttention: false }
      const nonZero = exit.exitCode !== null && exit.exitCode !== 0
      return {
        phase: 'done',
        title: '已执行',
        badge: nonZero ? '非零退出' : null,
        detail: `exit=${exit.exitCode ?? '—'} · ${dur}`,
        needsAttention: nonZero,
      }
    }
    if (card.tool === 'ask_user') {
      const answered = askAnswered(card)
      if (answered !== null) return { phase: 'done', title: answered ? '已作答' : '未答', badge: null, detail: null, needsAttention: false }
    }
    return { phase: 'done', title: toolVerb(card.tool, 'done'), badge: null, detail: null, needsAttention: false }
  }
  // 无结果、无授权拒绝、回合已不在跑：结果未落链（停止 / 中断）——显式呈现，不猜成功
  return { phase: 'missing', title: toolVerb(card.tool, 'missing'), badge: '结果未落链', detail: null, needsAttention: true }
}

export function toolNeedsAttention(card: ToolCard): boolean {
  return toolLifecycle(card, { authzWaiting: false }).needsAttention
}

// ────────────── 分类 ──────────────

export type ToolCategory = 'read' | 'write' | 'command' | 'agent' | 'ask' | 'todo' | 'browser' | 'code' | 'other'

export function toolCategory(tool: string): ToolCategory {
  if (tool === 'fs_read' || tool === 'fileviewer_get_view') return 'read'
  if (tool === 'fs_write' || tool === 'fs_delete') return 'write'
  if (tool === 'bash_run') return 'command'
  if (tool === 'run_code') return 'code'
  if (tool === 'subagent_spawn' || tool === 'subagent_join' || tool === 'subagent_kill') return 'agent'
  if (tool === 'ask_user') return 'ask'
  if (tool === 'todo_write') return 'todo'
  if (tool === 'browser_open' || tool === 'browser_act' || tool === 'browser_read' || tool === 'browser_shot') return 'browser'
  return 'other'
}
