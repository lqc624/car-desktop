/**
 * 0.34.0 P1-7：Composer 原子引用 / 草稿胶囊 / 发送拼装 + Enter 投递模式（纯函数面，node 可测）。
 *
 * 口径：
 *  - 引用胶囊 = 端侧元数据（按 ws::sid 隔离，localStorage 持久，不落链）；发送时把引用拼到正文之后
 *    （引用块与正文由 `---` 分隔——模型可见，原文不改写）；空引用 / 空白引用丢弃；
 *  - 四种原子引用：quote（选区引用）/ file（@ 文件）/ dir（@ 目录）/ session（@ 会话）；
 *  - 草稿正文仍存旧 key（car-desktop.draft::ws::sid），胶囊单独存
 *    `car-desktop.composerRefs.v1::ws::sid`——旧草稿向后兼容（读不到胶囊 = 空数组）；
 *  - 投递模式：'steer'（忙时立即入宿主队列，缺省 = 0.33 行为）/ 'queue'（本地排队，当前回合收口后自动发）；
 *    localStorage `car-desktop.deliveryMode`，坏值回退 steer。
 */
import type { KV } from './kv.ts'

export type ComposerRefKind = 'quote' | 'file' | 'dir' | 'session'

export interface ComposerRef {
  id: string
  kind: ComposerRefKind
  /** 芯片显示名（短） */
  label: string
  /** 实际值：quote = 引用文本；file/dir = 相对路径；session = 会话 id */
  value: string
  /** session 引用的标题（可选） */
  sub?: string
}

export type DeliveryMode = 'steer' | 'queue'

export const COMPOSER_REFS_KEY_PREFIX = 'car-desktop.composerRefs.v1'
export const DELIVERY_MODE_KEY = 'car-desktop.deliveryMode'
export const DEFAULT_DELIVERY_MODE: DeliveryMode = 'steer'

export function composerRefsKey(wsId: string, sessionId: string): string {
  return `${COMPOSER_REFS_KEY_PREFIX}::${wsId}::${sessionId}`
}

export function makeRef(kind: ComposerRefKind, value: string, label?: string, sub?: string): ComposerRef {
  const v = value.trim()
  const id = `${kind}:${v}`
  return { id, kind, value: v, label: label ?? (kind === 'quote' ? quoteLabel(v) : v), ...(sub ? { sub } : {}) }
}

export function quoteLabel(text: string, max = 28): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(flat)
  return chars.length <= max ? flat : chars.slice(0, max).join('') + '…'
}

export function normalizeRef(raw: unknown): ComposerRef | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const kind = r['kind']
  if (kind !== 'quote' && kind !== 'file' && kind !== 'dir' && kind !== 'session') return null
  if (typeof r['value'] !== 'string' || r['value'].trim().length === 0) return null
  const value = r['value'].trim()
  const label = typeof r['label'] === 'string' && r['label'].trim().length > 0 ? r['label'].trim() : value
  const ref: ComposerRef = { id: `${kind}:${value}`, kind, value, label }
  if (typeof r['sub'] === 'string' && r['sub'].trim().length > 0) ref.sub = r['sub'].trim()
  return ref
}

export function normalizeComposerRefs(raw: unknown): ComposerRef[] {
  if (!Array.isArray(raw)) return []
  const out: ComposerRef[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const r = normalizeRef(item)
    if (!r || seen.has(r.id)) continue
    seen.add(r.id)
    out.push(r)
  }
  return out
}

/** 添加引用（按 kind:value 去重——重复添加只刷新标签 / 顺序不变） */
export function addComposerRef(list: readonly ComposerRef[], ref: ComposerRef): ComposerRef[] {
  const i = list.findIndex((x) => x.id === ref.id)
  if (i < 0) return [...list, ref]
  const next = [...list]
  next[i] = ref
  return next
}

export function removeComposerRef(list: readonly ComposerRef[], id: string): ComposerRef[] {
  return list.filter((x) => x.id !== id)
}

export function readComposerRefs(store: KV | null, wsId: string, sessionId: string): ComposerRef[] {
  if (!store) return []
  try {
    const raw = store.getItem(composerRefsKey(wsId, sessionId))
    if (!raw) return []
    return normalizeComposerRefs(JSON.parse(raw))
  } catch {
    return []
  }
}

export function writeComposerRefs(store: KV | null, wsId: string, sessionId: string, refs: readonly ComposerRef[]): boolean {
  if (!store) return false
  const key = composerRefsKey(wsId, sessionId)
  try {
    if (refs.length === 0) store.removeItem(key)
    else store.setItem(key, JSON.stringify(refs))
    return true
  } catch {
    return false
  }
}

/**
 * 发送拼装：正文 + 引用块（引用块逐条成行；quote 用 `> ` 引用块；@ 文件/目录/会话可被模型辨识）。
 * 无引用 → 原样返回正文（不改变既有发送字节）。
 */
export function composeSendText(text: string, refs: readonly ComposerRef[]): string {
  const body = text.trim()
  if (refs.length === 0) return body
  const lines: string[] = []
  for (const r of refs) {
    if (r.kind === 'quote') {
      const quoted = r.value
        .split(/\r?\n/)
        .map((l) => `> ${l}`)
        .join('\n')
      lines.push(quoted)
    } else if (r.kind === 'file') lines.push(`@文件 ${r.value}`)
    else if (r.kind === 'dir') lines.push(`@目录 ${r.value}`)
    else lines.push(`@会话 ${r.sub ? `${r.sub}（${r.value}）` : r.value}`)
  }
  const block = `引用：\n${lines.join('\n')}`
  return body ? `${body}\n\n---\n${block}` : block
}

export function normalizeDeliveryMode(raw: unknown): DeliveryMode {
  return raw === 'queue' ? 'queue' : 'steer'
}

export function readDeliveryMode(store: KV | null): DeliveryMode {
  if (!store) return DEFAULT_DELIVERY_MODE
  try {
    return normalizeDeliveryMode(store.getItem(DELIVERY_MODE_KEY))
  } catch {
    return DEFAULT_DELIVERY_MODE
  }
}

export function writeDeliveryMode(store: KV | null, mode: DeliveryMode): void {
  if (!store) return
  try {
    store.setItem(DELIVERY_MODE_KEY, mode)
  } catch {
    /* 端侧偏好降级 */
  }
}

export function deliveryModeLabel(mode: DeliveryMode): string {
  return mode === 'queue' ? '排队' : '引导'
}