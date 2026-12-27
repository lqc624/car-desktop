/**
 * 0.37.0（清单 F2 c / F5a）：审计流水页两类行的纯文案——授权留痕行显示原因；注入行显示注入类型与关键 meta。
 * 纯函数、零 I/O；数据源 = 链上事件的 payload 与 meta（链事实本体，此处只做展示投影）。
 * 此前两类行都只出载荷前 96 字符：授权行看不出「凭什么拒」，注入行看不出是哪类注入
 * （载荷是注入正文字符串——前 96 字符只是正文开头）。
 */

/** 单个值 / 附注的上屏上限 */
const CLIP = 240
/** 原始值键（计数 / 档位 / 标签）的上屏上限 */
const CLIP_VALUE = 60
/** 指纹类键（sha256 / git HEAD）只出前 12 位——与插件面板「sha256 前 12 位」同口径 */
const FP_KEYS = /sha256|hash|head$/i
const FP_LEN = 12
/** 字符串数组的上屏上限（条数 / 字符） */
const ARR_ITEMS = 5
const ARR_CHARS = 80

const clip = (s: string, max: number): string => (s.length > max ? s.slice(0, max) + '…' : s)
const str = (v: unknown): string => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v))
const baseName = (p: string): string => {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts.at(-1) ?? p
}

/**
 * 授权留痕行：`决策 <decision> · <decidedBy>[ · 附注 <note>] · 原因 <reason>`。
 * 附注 = 用户在确认卡填的理由（批准 / 拒绝两档皆可带）；原因取 `meta.reason`（内核 ≥ 1.30.2 落链前已脱敏——
 * F1；存量链原样呈现）。缺落的部分不出。
 */
export function auditAuthzRowText(payload: Record<string, unknown>, meta: Record<string, unknown> | null | undefined): string {
  const head = `决策 ${str(payload['decision'])} · ${str(payload['decidedBy'])}`
  const note = typeof payload['note'] === 'string' && payload['note'].trim() ? payload['note'].trim() : ''
  const reason = typeof (meta ?? {})['reason'] === 'string' ? ((meta ?? {})['reason'] as string) : ''
  return `${head}${note ? ` · 附注 ${clip(note, CLIP)}` : ''}${reason ? ` · 原因 ${clip(reason, CLIP)}` : ''}`
}

/**
 * 注入行：`注入 <类型> · k=v …`——meta 里除类型外的键按落链顺序列出：原始值原样（指纹类只出前 12 位；
 * 路径只出文件名——路径值不打印的既有纪律）；字符串数组取前 5 项；其余数组 / 对象只出长度。
 * 非注入 meta（无 injection 键）= null，调用方维持旧行。
 */
export function auditInjectionRowText(meta: Record<string, unknown> | null | undefined): string | null {
  const m = meta ?? {}
  const type = typeof m['injection'] === 'string' ? m['injection'] : null
  if (!type) return null
  const parts: string[] = []
  for (const [k, v] of Object.entries(m)) {
    if (k === 'injection' || v === null || v === undefined) continue
    if (k === 'path') {
      parts.push(`file=${clip(baseName(str(v)), CLIP_VALUE)}`)
    } else if (typeof v === 'string') {
      parts.push(`${k}=${FP_KEYS.test(k) ? v.slice(0, FP_LEN) : clip(v, CLIP_VALUE)}`)
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      parts.push(`${k}=${v}`)
    } else if (Array.isArray(v)) {
      parts.push(v.every((x) => typeof x === 'string') ? `${k}=${clip(v.slice(0, ARR_ITEMS).join('、'), ARR_CHARS)}${v.length > ARR_ITEMS ? ` …共 ${v.length}` : ''}` : `${k}=${v.length} 项`)
    }
    // 对象：不展开（注入 meta 不放对象——留作口径，出现时不猜）
  }
  return `注入 ${type}${parts.length ? ` · ${parts.join(' · ')}` : ''}`
}
