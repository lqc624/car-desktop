/**
 * 0.34.0 P1-9：会话头导出——Markdown 生成（复制 / 下载）+ 纯函数面。
 *
 * 口径：只导出链上 user / assistant 正文（按 seq 序；续轮 / 收尾轮不导出——meta.source 为 continuation/wrapup）；
 * 工具调用 / 授权 / 审计事实仍走既有取证包导出（audit:export），两者口径不同、互不替代。
 */
export interface ExportEventLike {
  seq: number
  kind: string
  payload: unknown
  meta?: Record<string, unknown> | null
}

function textOf(payload: unknown): string {
  if (typeof payload === 'string') return payload
  if (payload && typeof payload === 'object') {
    const p = payload as { text?: unknown; content?: unknown }
    if (typeof p.text === 'string') return p.text
    if (typeof p.content === 'string') return p.content
  }
  return ''
}

function driven(e: ExportEventLike): boolean {
  const src = e.meta?.['source']
  return src === 'continuation' || src === 'wrapup'
}

export function buildSessionMarkdown(title: string, events: readonly ExportEventLike[], now: number = Date.now()): string {
  const lines: string[] = [`# ${title || '会话导出'}`, '', `> 导出时间：${new Date(now).toISOString()} · 仅含链上 user / assistant 正文（工具与审计事实见取证包）`, '']
  let n = 0
  for (const e of events) {
    if (e.kind !== 'user' && e.kind !== 'assistant') continue
    if (e.kind === 'user' && driven(e)) continue
    const text = textOf(e.payload).trim()
    if (!text) continue
    n++
    lines.push(e.kind === 'user' ? `## 用户` : `## 助手`)
    lines.push('')
    lines.push(text)
    lines.push('')
  }
  if (n === 0) lines.push('（本会话暂无可导出的对话正文）', '')
  return lines.join('\n').trimEnd() + '\n'
}

/** 文件名安全化：去路径分隔 / 控制字符，限 60 字符 */
export function exportFileName(title: string, ext: 'md' | 'zip' = 'md'): string {
  const safe = String(title || '会话').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim()
  const chars = Array.from(safe || '会话')
  const short = chars.length > 60 ? chars.slice(0, 60).join('') : chars.join('')
  return `${short}.${ext}`
}

let crcTable: Uint32Array | null = null
function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function dosDateTime(d: Date): { time: number; date: number } {
  const year = Math.max(1980, d.getFullYear())
  return {
    time: ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((Math.floor(d.getSeconds() / 2)) & 31),
    date: (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31),
  }
}

/**
 * 0.34.0 P1-9：会话 ZIP 导出（纯函数，无需第三方依赖）。
 * 结构：transcript.md（与 Markdown 导出同口径的对话正文）+ meta.json（标题 / 导出时间 / 事件总数 / 格式版本）。
 * 仅 store（不压缩），UTF-8 文件名标志位；标准 local header + central directory + EOCD。
 */
export function buildSessionZip(title: string, events: readonly ExportEventLike[], now: number = Date.now()): Uint8Array {
  const enc = new TextEncoder()
  const meta =
    JSON.stringify(
      { format: 'car-session-export/1', title: title || '会话导出', exportedAt: new Date(now).toISOString(), eventCount: events.length },
      null,
      2,
    ) + '\n'
  const files = [
    { name: 'transcript.md', data: enc.encode(buildSessionMarkdown(title, events, now)) },
    { name: 'meta.json', data: enc.encode(meta) },
  ]
  const dt = dosDateTime(new Date(now))
  const chunks: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const f of files) {
    const name = enc.encode(f.name)
    const crc = crc32(f.data)
    const local = new Uint8Array(30 + name.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true) // UTF-8 文件名
    lv.setUint16(8, 0, true) // store
    lv.setUint16(10, dt.time, true)
    lv.setUint16(12, dt.date, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, f.data.length, true)
    lv.setUint32(22, f.data.length, true)
    lv.setUint16(26, name.length, true)
    lv.setUint16(28, 0, true)
    local.set(name, 30)
    chunks.push(local, f.data)

    const cen = new Uint8Array(46 + name.length)
    const cv = new DataView(cen.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 0, true)
    cv.setUint16(12, dt.time, true)
    cv.setUint16(14, dt.date, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, f.data.length, true)
    cv.setUint32(24, f.data.length, true)
    cv.setUint16(28, name.length, true)
    cv.setUint16(30, 0, true)
    cv.setUint16(32, 0, true)
    cv.setUint16(34, 0, true)
    cv.setUint16(36, 0, true)
    cv.setUint32(38, 0, true)
    cv.setUint32(42, offset, true)
    cen.set(name, 46)
    central.push(cen)
    offset += local.length + f.data.length
  }
  let centralSize = 0
  for (const c of central) centralSize += c.length
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(4, 0, true)
  ev.setUint16(6, 0, true)
  ev.setUint16(8, files.length, true)
  ev.setUint16(10, files.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)
  ev.setUint16(20, 0, true)
  const all = [...chunks, ...central, eocd]
  let total = 0
  for (const a of all) total += a.length
  const out = new Uint8Array(total)
  let p = 0
  for (const a of all) {
    out.set(a, p)
    p += a.length
  }
  return out
}