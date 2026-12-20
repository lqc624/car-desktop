/**
 * 0.29.0 批 D（ZS-13）：会话级阅读位的持久化——端侧元数据（localStorage，按 `ws::sid` 隔离；不落链）。
 *
 * 口径：
 *  - lastSeenSeq = 用户在该会话读到的链 seq（贴底离开 = 链头；上翻中离开 = 脱钉锚点）；
 *  - 未读 = lastSeenSeq < 链头 seq（宿主 session:list 的 headSeq）；无记录（从未打开）= 不算未读
 *    （旧会话不得在升级后集体亮「未读」）；
 *  - 存储不可用（隐私模式 / 配额满）= 偏好降级，不阻塞。
 */
import type { KV } from './kv.ts'

export const SEEN_KEY_PREFIX = 'car-desktop.seen'

export function seenKey(wsId: string, sessionId: string): string {
  return `${SEEN_KEY_PREFIX}::${wsId}::${sessionId}`
}

export function readSeen(store: KV | null, key: string): number | null {
  if (!store) return null
  try {
    const raw = store.getItem(key)
    if (raw == null) return null
    const n = Number(raw)
    return Number.isFinite(n) && n >= 0 ? n : null
  } catch {
    return null
  }
}

/** 写阅读位（seq = null 清除——会话删除 / 全部已读） */
export function writeSeen(store: KV | null, key: string, seq: number | null): void {
  if (!store) return
  try {
    if (seq === null) store.removeItem(key)
    else store.setItem(key, String(seq))
  } catch { /* 端侧偏好降级 */ }
}

/** 枚举形存储（localStorage 自带 length / key——node 测试替身同形） */
export interface KVEnumerable extends KV {
  readonly length: number
  key(index: number): string | null
}

/** 启动装载全部阅读位（key → seq）——传入可枚举的存储替身；null = 空 */
export function loadSeen(store: KVEnumerable | null): Map<string, number | null> {
  const out = new Map<string, number | null>()
  if (!store) return out
  try {
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i)
      if (k === null || !k.startsWith(SEEN_KEY_PREFIX + '::')) continue
      out.set(k, readSeen(store, k))
    }
  } catch { /* 端侧偏好降级 */ }
  return out
}

/** 未读判定：有阅读位且小于链头；无记录 / 无链头 = 未读为假 */
export function isUnread(seen: number | null | undefined, headSeq: number | null | undefined): boolean {
  if (seen === null || seen === undefined || headSeq === null || headSeq === undefined) return false
  return seen < headSeq
}
