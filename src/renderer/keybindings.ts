/**
 * 0.26.0 批 C（ZS-10）：快捷键最小集与重绑的纯函数面。
 *
 * 裁决（2026-12-13）：重绑 = **冲突即拒**（明示占用者，fail-visible，不静默覆盖）+ **默认键位不可被
 * 其它功能占用**；偏好落 **localStorage**（端侧元数据，不落链——Q-ZS4）。单项【恢复默认】+ 整页
 * 【全部恢复默认】。默认值是六组最小集（方案 §4 ZS-10）。
 */
import type { KV } from './kv.ts'

export type KeyAction = 'newSession' | 'sessionSwitch' | 'findInSession' | 'stopTurn' | 'steerSend' | 'prevSession' | 'nextSession'

export interface Combo {
  ctrl: boolean
  alt: boolean
  shift: boolean
  meta: boolean
  /** KeyboardEvent.key 归一形态（单字符转小写） */
  key: string
}

export interface KeyEventLike {
  key: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
}

export const ACTION_ORDER: readonly KeyAction[] = [
  'newSession',
  'sessionSwitch',
  'findInSession',
  'stopTurn',
  'steerSend',
  'prevSession',
  'nextSession',
]

export const ACTION_LABEL: Record<KeyAction, string> = {
  newSession: '新建会话',
  sessionSwitch: '会话搜索 / 切换',
  findInSession: '会话内查找',
  stopTurn: '停止当前回合',
  steerSend: '忙时引导发出',
  prevSession: '上一个会话',
  nextSession: '下一个会话',
}

const combo = (key: string, ctrl = false): Combo => ({ ctrl, alt: false, shift: false, meta: false, key })

/** 六组最小集（方案 §4 ZS-10） */
export const DEFAULT_BINDINGS: Readonly<Record<KeyAction, Combo>> = {
  newSession: combo('n', true),
  sessionSwitch: combo('k', true),
  findInSession: combo('f', true),
  stopTurn: combo('Escape'),
  steerSend: combo('Enter', true),
  prevSession: combo('ArrowUp', true),
  nextSession: combo('ArrowDown', true),
}

const normKey = (k: string): string => (k.length === 1 ? k.toLowerCase() : k)

export function comboOf(e: KeyEventLike): Combo {
  return { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey, key: normKey(e.key) }
}

export function sameCombo(a: Combo, b: Combo): boolean {
  return a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.meta === b.meta && normKey(a.key) === normKey(b.key)
}

const KEY_TEXT: Record<string, string> = { Escape: 'Esc', ArrowUp: '↑', ArrowDown: '↓', Enter: 'Enter', ' ': 'Space' }

export function formatCombo(c: Combo): string {
  const parts: string[] = []
  if (c.ctrl) parts.push('Ctrl')
  if (c.alt) parts.push('Alt')
  if (c.shift) parts.push('Shift')
  if (c.meta) parts.push('Meta')
  parts.push(KEY_TEXT[c.key] ?? (c.key.length === 1 ? c.key.toUpperCase() : c.key))
  return parts.join('+')
}

/** 按键事件命中哪个动作（null = 不命中任何绑定） */
export function matchAction(bindings: Record<KeyAction, Combo>, e: KeyEventLike): KeyAction | null {
  const c = comboOf(e)
  for (const a of ACTION_ORDER) if (sameCombo(bindings[a], c)) return a
  return null
}

/**
 * 编辑态（输入框 / 文本域）里放行哪些动作——「输入框内冲突键除外」（方案 §4 ZS-10）。
 * 放行 = 明确要求在输入框内生效的三项；其余（Ctrl+N / Ctrl+K / Ctrl+↑↓——文本域里是光标移动）不抢键。
 */
const EDITABLE_ALLOWED: ReadonlySet<KeyAction> = new Set<KeyAction>(['steerSend', 'stopTurn', 'findInSession'])

export function allowedInEditable(action: KeyAction): boolean {
  return EDITABLE_ALLOWED.has(action)
}

export type RebindResult =
  | { ok: true; bindings: Record<KeyAction, Combo>; occupant: null }
  | { ok: false; reason: string; occupant: KeyAction | null }

/**
 * 重绑校验（2026-12-13 裁决）：
 *  1. 纯打字键（无 Ctrl / Alt / Meta）一律拒——不抢正常输入（Esc 例外：停止回合本就无修饰键）；
 *  2. 撞任一**默认键位**（即使占用者已改走）→ 拒（默认键位不可被其它功能占用）；
 *  3. 撞其它动作的**当前键位** → 拒并点名占用者（冲突即拒，不静默覆盖）。
 * 撞自己的默认键位 = 改回默认，允许。
 */
export function validateRebind(bindings: Record<KeyAction, Combo>, action: KeyAction, next: Combo): RebindResult {
  const key = normKey(next.key)
  if (key === '') return { ok: false, reason: '按键为空——请先按下要绑定的组合键', occupant: null }
  if (!next.ctrl && !next.alt && !next.meta && key !== 'Escape') {
    return { ok: false, reason: `「${formatCombo({ ...next, key })}」没有 Ctrl / Alt / Meta 修饰——会抢走正常打字，请改用组合键（Esc 例外）`, occupant: null }
  }
  for (const a of ACTION_ORDER) {
    if (a === action) continue
    if (sameCombo(DEFAULT_BINDINGS[a], next)) {
      return {
        ok: false,
        reason: `「${formatCombo({ ...next, key })}」是「${ACTION_LABEL[a]}」的默认键位——默认键位不可被其它功能占用（可改绑「${ACTION_LABEL[a]}」本身，或先把它恢复默认）`,
        occupant: a,
      }
    }
  }
  for (const a of ACTION_ORDER) {
    if (a === action) continue
    if (sameCombo(bindings[a], next)) {
      return { ok: false, reason: `「${formatCombo({ ...next, key })}」已被「${ACTION_LABEL[a]}」占用——冲突即拒，不静默覆盖`, occupant: a }
    }
  }
  return { ok: true, bindings: { ...bindings, [action]: { ...next, key } }, occupant: null }
}

export function isDefaultBinding(action: KeyAction, c: Combo): boolean {
  return sameCombo(DEFAULT_BINDINGS[action], c)
}

/** 单项恢复默认（只动这一项） */
export function resetAction(bindings: Record<KeyAction, Combo>, action: KeyAction): Record<KeyAction, Combo> {
  return { ...bindings, [action]: { ...DEFAULT_BINDINGS[action] } }
}

/** 全部恢复默认 */
export function resetAll(): Record<KeyAction, Combo> {
  const out = {} as Record<KeyAction, Combo>
  for (const a of ACTION_ORDER) out[a] = { ...DEFAULT_BINDINGS[a] }
  return out
}

/** 只持久化与默认不同的部分（端侧偏好最小面） */
export function overridesOf(bindings: Record<KeyAction, Combo>): Partial<Record<KeyAction, Combo>> {
  const out: Partial<Record<KeyAction, Combo>> = {}
  for (const a of ACTION_ORDER) if (!isDefaultBinding(a, bindings[a])) out[a] = { ...bindings[a] }
  return out
}

/** 读回：未知动作 / 非法形态 / 撞默认键位 / 无修饰键 → 该项回落默认（不猜） */
export function bindingsFromOverrides(overrides: unknown): Record<KeyAction, Combo> {
  const out = resetAll()
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) return out
  const src = overrides as Record<string, unknown>
  for (const a of ACTION_ORDER) {
    const v = src[a]
    if (v === null || typeof v !== 'object' || Array.isArray(v)) continue
    const o = v as Record<string, unknown>
    if (
      typeof o['key'] !== 'string' ||
      typeof o['ctrl'] !== 'boolean' ||
      typeof o['alt'] !== 'boolean' ||
      typeof o['shift'] !== 'boolean' ||
      typeof o['meta'] !== 'boolean'
    ) {
      continue
    }
    const cand: Combo = { ctrl: o['ctrl'], alt: o['alt'], shift: o['shift'], meta: o['meta'], key: normKey(o['key']) }
    const r = validateRebind(out, a, cand)
    if (r.ok) out[a] = { ...cand }
  }
  return out
}

export const KEYBINDINGS_STORAGE_KEY = 'car-desktop.keybindings'

export function readBindings(store: KV | null): Record<KeyAction, Combo> {
  if (!store) return resetAll()
  let raw: string | null = null
  try {
    raw = store.getItem(KEYBINDINGS_STORAGE_KEY)
  } catch {
    return resetAll()
  }
  if (raw === null) return resetAll()
  try {
    return bindingsFromOverrides(JSON.parse(raw))
  } catch {
    return resetAll()
  }
}

export function writeBindings(store: KV | null, bindings: Record<KeyAction, Combo>): void {
  if (!store) return
  try {
    store.setItem(KEYBINDINGS_STORAGE_KEY, JSON.stringify(overridesOf(bindings)))
  } catch {
    /* 存储不可用 = 端侧偏好降级，不阻塞 */
  }
}
