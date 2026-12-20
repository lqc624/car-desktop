/**
 * 会话文件助手（宿主核心；零 Electron import）
 *
 * 口径（S2 扩展）：
 *  - 事实本体 = <workspace>/.car/sessions/<sessionId>.jsonl（内核 SessionLog/
 *    SessionFileStore 落盘形态，桌面不另设事实源）；
 *  - **桌面索引面** = <workspace>/.car/session-index.json（标题/删除态等 UI 元数据，
 *    权威源；区别于内核 sessions-index.db 的 CLI 索引）——删除 = 索引标 deleted，
 *    JSONL 文件保留不销毁（审计红线：日志不可变）；
 *  - 链上留痕（session/rename、session/delete）仅 resumable 句柄可落（D-S2-6），
 *    索引面恒为列表渲染权威。
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { SessionEventDTO, SessionInfo } from '../shared/ipc-contract.ts'
import { parseEventLine } from './model.ts'

const SESSION_ID_RE = /^[A-Za-z0-9_-]+$/
const WORKSPACE_ID_RE = /^[A-Za-z0-9_-]+$/

export interface SessionIndexEntry {
  title?: string
  deleted?: boolean
  /** T-K2-4：随父删除级联标记（值 = 父会话 id——审计定位「为什么不见了」） */
  deletedWithParent?: string
  /** 0.13.0（Z-1 / D-Z13-4）：分叉谱系（值 = 源会话 id——fork-in/out 标记的索引侧镜像） */
  forkedFrom?: string
  /** 0.29.0 批 D（ZS-13）：置顶（端侧列表态；不落链） */
  pinned?: boolean
  /** 0.29.0 批 D（ZS-13）：归档（端侧列表态；不落链。运行中禁归档由 service 裁决） */
  archived?: boolean
}

export interface SessionIndexFile {
  sessions: Record<string, SessionIndexEntry>
}

export function sessionsDirFor(workspaceRoot: string): string {
  return join(workspaceRoot, '.car', 'sessions')
}

// ─────────────────────────────────────────────────────────────────────────────
// v0.20 批三 · 会话/日志存储全局数据根解析（2026-11-28 用户裁决：全局数据根 + 冻结原地）
//
// 口径：
//  - 缺省档 = sessionsDirFor（就地 .car/sessions/，现状零变化）；改道后 primary =
//    `<数据根>/<工作区目录名>_<workspaceId8>/sessions/`（id 后缀防同名工作区碰撞）；
//  - **冻结原地**：改道只对改道后新会话生效——已有 JSONL 原地不动，resume 续写原文件
//    （链不断，审计红线零触碰）；fileFor 按存在性逐级探测（primary → 历史根 → 缺省档），
//    目录在会话创建时刻冻结，不做文件搬移；
//  - scanDirs = 聚合扫描集（primary 在前，去重保序）——列表/对账/计量/doctor 扫描统一走此；
//  - 索引面（session-index.json）与记忆/能力库仍走工作区 .car/——本批只改道会话/日志 JSONL。
// ─────────────────────────────────────────────────────────────────────────────

/** 数据根设置切片（sessionStorageStore.get() 形态；readonly 防 plan 计算误改） */
export interface SessionStorageConfig {
  dataRoot: string | null
  dataRootHistory: readonly string[]
}

export interface SessionStoragePlan {
  /** 新会话落盘基目录（SessionCreate / fork 子链统一走此；创建方负责 mkdir） */
  primary: string
  /** 聚合扫描目录集（primary 在前 → 历史根 → 缺省档；去重保序） */
  scanDirs: string[]
  /** 既有会话文件定位：primary → 历史根 → 缺省档逐级探测；均不存在 = primary 新建位 */
  fileFor(sessionId: string): string
  /** 会话冻结目录（已存在文件所在目录；不存在 = primary）——句柄装配/子链恢复用 */
  dirFor(sessionId: string): string
}

/** 数据根下工作区子目录段：`<目录名>_<workspaceId8>`（id 后缀防同名碰撞；段内禁控制字符，收尾点/空格剥除——NTFS 尾随语义） */
function dataRootSegmentFor(workspaceRoot: string, workspaceId: string): string {
  const seg = basename(workspaceRoot)
    .replace(/[\x00-\x1f]/g, '')
    .replace(/[. ]+$/, '')
    .trim()
  return `${seg || 'workspace'}_${workspaceId}`
}

export function sessionStoragePlan(workspaceRoot: string, workspaceId: string, cfg: SessionStorageConfig): SessionStoragePlan {
  assertSafeId('工作区', workspaceId)
  const legacyDir = sessionsDirFor(workspaceRoot)
  const subDirs = new Map<string, string>()
  const dirUnder = (root: string): string => {
    let dir = subDirs.get(root)
    if (!dir) {
      dir = join(root, dataRootSegmentFor(workspaceRoot, workspaceId), 'sessions')
      subDirs.set(root, dir)
    }
    return dir
  }
  const primary = cfg.dataRoot === null ? legacyDir : dirUnder(cfg.dataRoot)
  const scanDirs: string[] = []
  const seen = new Set<string>()
  const pushDir = (dir: string): void => {
    const key = resolve(dir).toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    scanDirs.push(dir)
  }
  pushDir(primary)
  for (const root of cfg.dataRootHistory) pushDir(dirUnder(root))
  pushDir(legacyDir)
  const fileFor = (sessionId: string): string => {
    assertSafeId('会话', sessionId)
    for (const dir of scanDirs) {
      const p = join(dir, sessionId + '.jsonl')
      if (existsSync(p)) return p
    }
    return join(primary, sessionId + '.jsonl')
  }
  const dirFor = (sessionId: string): string => {
    assertSafeId('会话', sessionId)
    for (const dir of scanDirs) {
      if (existsSync(join(dir, sessionId + '.jsonl'))) return dir
    }
    return primary
  }
  return { primary, scanDirs, fileFor, dirFor }
}

function indexPath(workspaceRoot: string): string {
  return join(workspaceRoot, '.car', 'session-index.json')
}

export function readSessionIndex(workspaceRoot: string): SessionIndexFile {
  const p = indexPath(workspaceRoot)
  if (!existsSync(p)) return { sessions: {} }
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as SessionIndexFile
    return parsed.sessions && typeof parsed.sessions === 'object' ? parsed : { sessions: {} }
  } catch {
    // 索引损坏不阻塞会话面（派生缓存语义，与内核 index-updater 同纪律）——按空索引续跑
    return { sessions: {} }
  }
}

export function writeSessionIndex(workspaceRoot: string, idx: SessionIndexFile): void {
  writeFileSync(indexPath(workspaceRoot), JSON.stringify(idx, null, 2), 'utf8')
}

export function assertSafeId(kind: '会话' | '工作区', id: string): void {
  const re = kind === '会话' ? SESSION_ID_RE : WORKSPACE_ID_RE
  if (!re.test(id)) {
    throw new Error(`CAR-E-DESKTOP: 非法 ${kind} id（${id.slice(0, 32)}）——仅允许字母数字下划线连字符`)
  }
}

/** 会话 JSONL 全量解析（fail-visible：行结构与 SessionEventDTO 镜像失配即抛；plan.fileFor 冻结定位） */
export function parseSessionEvents(sessionId: string, plan: SessionStoragePlan): SessionEventDTO[] {
  const p = plan.fileFor(sessionId)
  if (!existsSync(p)) {
    throw new Error(`CAR-E-DESKTOP: 会话不存在（${sessionId}）`)
  }
  return readFileSync(p, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => parseEventLine(l))
}

/** 会话列表聚合（scanDirs 全扫 + 主档优先去重——冻结原地语义的列表面；索引面仍在工作区 .car/） */
export function listSessions(workspaceRoot: string, workspaceId: string, plan: SessionStoragePlan): SessionInfo[] {
  assertSafeId('工作区', workspaceId)
  const idx = readSessionIndex(workspaceRoot)
  const seen = new Set<string>()
  const out: SessionInfo[] = []
  for (const dir of plan.scanDirs) {
    if (!existsSync(dir)) continue
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue
      const sid = f.slice(0, -'.jsonl'.length)
      if (seen.has(sid) || idx.sessions[sid]?.deleted) continue
      seen.add(sid)
      out.push(sessionInfo(workspaceRoot, workspaceId, sid, plan, idx))
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt)
}

/** 自动标题长度上限（0.29.0 批 D / ZS-13：首条 user 消息前 ~24 字；空白折成单空格） */
export const AUTO_TITLE_MAX = 24

/**
 * 自动标题派生（0.29.0 批 D / ZS-13）：首条 user 消息文本去首尾空白、空白折叠后截前 ~24 字
 * （ surrogate 对不劈开）；无可用文本 = null（仍显示「未命名会话」）。
 */
export function autoTitleOf(firstUserText: string | null | undefined): string | null {
  const squashed = String(firstUserText ?? '').replace(/\s+/g, ' ').trim()
  if (!squashed) return null
  const chars = Array.from(squashed)
  return chars.length <= AUTO_TITLE_MAX ? squashed : chars.slice(0, AUTO_TITLE_MAX).join('') + '…'
}

/**
 * 会话元信息（列表行数据源）。idx 可选传入（列表路径已读——避免逐会话重读索引文件）。
 * 0.29.0 批 D（ZS-13）：+headSeq / lastEventAt（链尾行）/ pinned / archived（索引）/ 自动标题
 * （索引无标题时由首条 user 消息派生，titleAuto=true；手动重命名写索引标题后不再派生）。
 */
export function sessionInfo(workspaceRoot: string, workspaceId: string, sessionId: string, plan: SessionStoragePlan, idxIn?: SessionIndexFile): SessionInfo {
  const p = plan.fileFor(sessionId)
  if (!existsSync(p)) throw new Error(`CAR-E-DESKTOP: 会话不存在（${sessionId}）`)
  const idx = idxIn ?? readSessionIndex(workspaceRoot)
  const lines = readFileSync(p, 'utf8').split('\n').filter((l) => l.trim().length > 0)
  // K2：子链 parentSessionId（首事件 session-start 载荷——列表面徽标数据源；解析失败不阻塞计数面）
  let parentSessionId: string | null = null
  let firstUserText: string | null = null
  let headSeq: number | null = null
  let lastEventAt: number | null = null
  for (const line of lines) {
    let ev: { seq?: unknown; ts?: unknown; kind?: string; payload?: unknown; meta?: Record<string, unknown> | null } | null = null
    try {
      ev = JSON.parse(line) as { seq?: unknown; ts?: unknown; kind?: string; payload?: unknown; meta?: Record<string, unknown> | null }
    } catch { /* 不可解析行（异常形态）= 该行不计入派生面 */ }
    if (!ev) continue
    if (typeof ev.seq === 'number') headSeq = ev.seq
    if (typeof ev.ts === 'number') lastEventAt = ev.ts
    if (parentSessionId === null && ev.kind === 'system') {
      const first = ev.payload as Record<string, unknown> | null
      if (first?.['type'] === 'session-start' && typeof first['parentSessionId'] === 'string') parentSessionId = first['parentSessionId']
    }
    // 自动标题只认用户亲手写的首条消息——驱动器代写的续轮 / 收尾轮（meta.source）不算
    const driven = ev.meta?.['source'] === 'continuation' || ev.meta?.['source'] === 'wrapup'
    if (firstUserText === null && ev.kind === 'user' && typeof ev.payload === 'string' && !driven) firstUserText = ev.payload
  }
  const entry = idx.sessions[sessionId]
  const titleAuto = entry?.title === undefined && firstUserText !== null
  return {
    sessionId,
    workspaceId,
    createdAt: statSync(p).birthtimeMs,
    eventCount: lines.length,
    title: entry?.title ?? (autoTitleOf(firstUserText) ?? '未命名会话'),
    ...(titleAuto ? { titleAuto: true } : {}),
    ...(entry?.pinned ? { pinned: true } : {}),
    ...(entry?.archived ? { archived: true } : {}),
    headSeq,
    lastEventAt,
    ...(parentSessionId ? { parentSessionId } : {}),
    // Z-1 延伸（0.15.0 / D-Z15-2）：分叉谱系透传（索引镜像——谱系面板构树数据源；无 = 缺省）
    ...(entry?.forkedFrom ? { forkedFrom: entry.forkedFrom } : {}),
  }
}
