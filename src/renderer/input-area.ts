/**
 * 0.26.0 批 C（ZS-9）：输入区四件的纯函数面——Enter 决策（含 IME 合成保护）/ 草稿存取 / 输入历史 /
 * 拖拽粘贴取路径 / 多行自动增高上限。
 *
 * 纪律：草稿是**端侧元数据**（渲染层 Map + localStorage 持久，按 `ws::sid` 隔离——不落链，Q-ZS4 裁决）；
 * 输入历史零新存储（直接读链上 user 消息）；拖拽 / 粘贴复用既有 attachmentAdd 通道（全文注入 / 路径登记
 * 两态不变），本模块只负责把文件对象归一成路径与跳过项。
 */
import type { ChatItem } from './chat-items.ts'
import type { KV } from './kv.ts'

// ────────────── Enter 决策（IME 合成保护） ──────────────

export type EnterDecision = 'send' | 'newline' | 'none'

export interface EnterKeyLike {
  key: string
  shiftKey: boolean
  /** 合成期按键（React 透出 nativeEvent.isComposing） */
  isComposing?: boolean
  /** 229 = 合成期按键（不带 isComposing 的旧形态） */
  keyCode?: number
}

/**
 * Enter 的处置：发送 / 换行 / 不归本函数管（`none`）。
 * IME 合成态（composing 标记、nativeEvent.isComposing、keyCode 229）一律 `none`——中文输入法回车是
 * 选词上屏，既不能把半截拼音发出去，也不该插换行。
 */
export function enterDecision(e: EnterKeyLike, composing: boolean): EnterDecision {
  if (e.key !== 'Enter') return 'none'
  if (composing || e.isComposing === true || e.keyCode === 229) return 'none'
  return e.shiftKey ? 'newline' : 'send'
}

// ────────────── 多行自动增高 ──────────────

/** 自动增高上限（约 8 行——超出转滚动，不让输入区吃掉消息流） */
export const MAX_INPUT_ROWS = 8

/** 目标高度 = 内容高，上限 maxRows 行（行高不可得时按 20px 兜底；至少一行） */
export function inputHeight(scrollHeight: number, lineHeight: number, maxRows: number = MAX_INPUT_ROWS): number {
  const lh = Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 20
  if (!Number.isFinite(scrollHeight) || scrollHeight <= 0) return Math.round(lh)
  return Math.max(Math.round(lh), Math.min(Math.round(scrollHeight), Math.round(lh * maxRows)))
}

// ────────────── 草稿（按 ws::sid 隔离，端侧不落链） ──────────────

export const DRAFT_KEY_PREFIX = 'car-desktop.draft'

export function draftKey(wsId: string, sessionId: string): string {
  return `${DRAFT_KEY_PREFIX}::${wsId}::${sessionId}`
}

export function readDraft(store: KV | null, key: string): string {
  if (!store) return ''
  try {
    return store.getItem(key) ?? ''
  } catch {
    return ''
  }
}

/** 写入草稿；空串 = 清除（发送成功后不留残稿） */
export function writeDraft(store: KV | null, key: string, text: string): void {
  if (!store) return
  try {
    if (text === '') store.removeItem(key)
    else store.setItem(key, text)
  } catch {
    /* 存储不可用 = 端侧偏好降级，不阻塞输入 */
  }
}

export function clearDraft(store: KV | null, key: string): void {
  writeDraft(store, key, '')
}

// ────────────── 输入历史（链上 user 消息，零新存储） ──────────────

/** 本会话历史 user 消息原文，最新在前（agent / 工具 / 叙事行不入历史） */
export function userHistoryTexts(items: readonly ChatItem[]): string[] {
  const out: string[] = []
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!
    if (it.kind === 'msg' && it.role === 'user' && it.text !== '') out.push(it.text)
  }
  return out
}

export interface HistoryState {
  /** null = 不在历史态；否则 = 当前召回第几条（0 = 最新） */
  idx: number | null
  /** 进入历史态前的输入（↓ 退到底时还原） */
  draft: string
}

export const historyInitial = (): HistoryState => ({ idx: null, draft: '' })

/** 只有「空输入 + 不在历史态」才武装 ↑（有字时 ↑ 是光标移动） */
export function shouldArmHistory(input: string, s: HistoryState): boolean {
  return s.idx === null && input === ''
}

export function historyUp(s: HistoryState, texts: readonly string[], current: string): { state: HistoryState; text: string } {
  if (texts.length === 0) return { state: s, text: current }
  if (s.idx === null) return { state: { idx: 0, draft: current }, text: texts[0]! }
  const idx = Math.min(s.idx + 1, texts.length - 1)
  return { state: { idx, draft: s.draft }, text: texts[idx]! }
}

export function historyDown(s: HistoryState, texts: readonly string[]): { state: HistoryState; text: string } {
  if (s.idx === null) return { state: s, text: s.draft }
  if (s.idx === 0) return { state: { idx: null, draft: s.draft }, text: s.draft }
  const idx = s.idx - 1
  return { state: { idx, draft: s.draft }, text: texts[idx]! }
}

/** Esc 退出历史态（输入框里的文本保留——只是不再被 ↑/↓ 接管） */
export function historyExit(s: HistoryState): HistoryState {
  return s.idx === null ? s : { idx: null, draft: s.draft }
}

// ────────────── 拖拽 / 粘贴取路径 ──────────────

export interface DropFile {
  name: string
  /** 桥面取到的磁盘路径；'' = 非磁盘文件（剪贴板截图等） */
  path: string
}

/** 按到达序去重收集路径；取不到路径的文件显式列入 skipped（禁静默丢） */
export function collectAttachPaths(files: readonly DropFile[]): { paths: string[]; skipped: string[] } {
  const paths: string[] = []
  const skipped: string[] = []
  const seen = new Set<string>()
  for (const f of files) {
    if (f.path === '') {
      skipped.push(f.name)
      continue
    }
    if (seen.has(f.path)) continue
    seen.add(f.path)
    paths.push(f.path)
  }
  return { paths, skipped }
}
