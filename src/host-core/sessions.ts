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
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, type Stats } from 'node:fs'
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

// ─────────────────────────────────────────────────────────────────────────────
// v0.31.0 批 F（ZS-17）· 列表侧车缓存——列表响应从 O(全部字节) 降到 O(文件数)
//
// 口径：
//  - 侧车 = <workspace>/.car/session-list-cache.json：索引旁的**派生缓存**（可删可重建；损坏 /
//    版本不符 / 条目残缺一律按空重建，永不阻塞会话面）。标题、删除态、置顶、归档的权威源仍是
//    session-index.json，侧车只承载「要读完整 JSONL 才能派生」的量：eventCount / updatedAt /
//    headSeq / lastKind / parentSessionId / 首条 user 自动标题基准；
//  - 对拍基准 = JSONL 的 stat（size + mtimeMs）。读路径先 stat，两值相符 = 命中（不读内容）；
//    任一漂移 = 重读该文件重建条目——外部写者（内核 CLI 续写等）与撕裂尾都经此被发现；
//  - 写路径：句柄 sink 在 store.append(fsync) 之后调 noteSessionAppended，按行推进条目（O(1)，
//    不读文件）。追加前盘面 size 与条目基线不符（外部先写过而钩子不知道）= 作废条目，下次列表
//    重建——禁在陈旧基线上累加；
//  - 冷启动：首次列表逐文件读内容建账（一次性，等于旧算法成本），其后每次列表只做 stat。
// ─────────────────────────────────────────────────────────────────────────────

export const SESSION_LIST_CACHE_FILE = 'session-list-cache.json'

export interface SessionListCacheEntry {
  /** 对拍基准：建账 / 推进时刻 JSONL 的字节数 */
  size: number
  /** 对拍基准：建账 / 推进时刻 JSONL 的 mtime（毫秒，浮点——JSON 往返无损） */
  mtimeMs: number
  /** 非空行数（含不可解析行——与旧算法 lines.length 同口径） */
  eventCount: number
  /** 链尾事件 ts（SessionInfo.lastEventAt 数据源） */
  updatedAt: number | null
  headSeq: number | null
  /** 链尾可解析事件的种类（会话末态诊断位——列表面暂不消费） */
  lastKind: string | null
  /** 文件是否以换行结尾；false = 撕裂尾（下一次追加会与半行粘成一行，行数不增） */
  tailNl: boolean
  parentSessionId: string | null
  /** 用户亲手写的首条消息是否存在（titleAuto 基准；驱动器代写续轮 / 收尾轮不算） */
  firstUser: boolean
  /** 自动标题（首条 user 消息派生，已截断）；null = 无可用文本 */
  autoTitle: string | null
}

export interface SessionListCacheFile {
  version: 1
  sessions: Record<string, SessionListCacheEntry>
}

export function sessionListCachePath(workspaceRoot: string): string {
  return join(workspaceRoot, '.car', SESSION_LIST_CACHE_FILE)
}

/** 写路径条目推进后的落盘去抖窗口（回合期间逐事件追加合并为一次写；读路径建账后立即落盘） */
const LIST_CACHE_FLUSH_MS = 300

interface ListCacheState {
  file: SessionListCacheFile
  dirty: boolean
  timer: ReturnType<typeof setTimeout> | null
  stats: { contentReads: number; hits: number }
}

/** 进程内副本（按工作区根分片；与 scanDirs 键同口径）——写路径 O(1) 推进的数据源 */
const listCacheStates = new Map<string, ListCacheState>()

function listCacheKey(workspaceRoot: string): string {
  return resolve(workspaceRoot).toLowerCase()
}

function emptyListCache(): SessionListCacheFile {
  return { version: 1, sessions: {} }
}

function isListCacheEntry(e: unknown): e is SessionListCacheEntry {
  if (!e || typeof e !== 'object') return false
  const o = e as Record<string, unknown>
  return (
    typeof o.size === 'number' && Number.isFinite(o.size) && o.size >= 0
    && typeof o.mtimeMs === 'number' && Number.isFinite(o.mtimeMs)
    && typeof o.eventCount === 'number' && Number.isInteger(o.eventCount) && o.eventCount >= 0
    && typeof o.tailNl === 'boolean'
    && typeof o.firstUser === 'boolean'
    && (o.parentSessionId === null || typeof o.parentSessionId === 'string')
    && (o.autoTitle === null || typeof o.autoTitle === 'string')
  )
}

/** 侧车读盘（不走进程内副本）：损坏 / 版本不符 = 空侧车；残缺条目剔除（下次列表重建） */
export function readSessionListCache(workspaceRoot: string): SessionListCacheFile {
  const p = sessionListCachePath(workspaceRoot)
  if (!existsSync(p)) return emptyListCache()
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8')) as SessionListCacheFile
    if (parsed?.version !== 1 || !parsed.sessions || typeof parsed.sessions !== 'object' || Array.isArray(parsed.sessions)) return emptyListCache()
    const sessions: Record<string, SessionListCacheEntry> = {}
    for (const [sid, e] of Object.entries(parsed.sessions)) if (isListCacheEntry(e)) sessions[sid] = e
    return { version: 1, sessions }
  } catch {
    // 派生缓存语义（与索引面同纪律）：损坏不阻塞会话面——按空侧车续跑，列表时重建
    return emptyListCache()
  }
}

function listCacheOf(workspaceRoot: string): ListCacheState {
  const key = listCacheKey(workspaceRoot)
  let st = listCacheStates.get(key)
  if (!st) {
    st = { file: readSessionListCache(workspaceRoot), dirty: false, timer: null, stats: { contentReads: 0, hits: 0 } }
    listCacheStates.set(key, st)
  }
  return st
}

/** 诊断面（验收量化 + 测试）：本进程对该工作区读过几次 JSONL 内容、命中几次侧车 */
export function sessionListCacheStats(workspaceRoot: string): { contentReads: number; hits: number } {
  const s = listCacheOf(workspaceRoot).stats
  return { contentReads: s.contentReads, hits: s.hits }
}

/** 进程内副本下线（先落盘再丢弃）——模拟冷启动（验收脚本 / 测试用；下次列表从侧车读盘） */
export function resetSessionListCache(workspaceRoot: string): void {
  const key = listCacheKey(workspaceRoot)
  const st = listCacheStates.get(key)
  if (!st) return
  flushSessionListCache(workspaceRoot, st)
  listCacheStates.delete(key)
}

function flushSessionListCache(workspaceRoot: string, st: ListCacheState): void {
  if (st.timer !== null) {
    clearTimeout(st.timer)
    st.timer = null
  }
  if (!st.dirty) return
  st.dirty = false
  try {
    const dir = join(workspaceRoot, '.car')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(sessionListCachePath(workspaceRoot), JSON.stringify(st.file), 'utf8')
  } catch (err) {
    // 落盘失败不影响列表正确性（内存副本仍准，下次冷启动重建）——可见但不阻塞
    console.error(`[host] 会话列表侧车落盘失败（下次列表重建）：${err instanceof Error ? err.message : String(err)}`)
  }
}

function markListCacheDirty(workspaceRoot: string, st: ListCacheState): void {
  st.dirty = true
  if (st.timer !== null) return
  st.timer = setTimeout(() => {
    st.timer = null
    flushSessionListCache(workspaceRoot, st)
  }, LIST_CACHE_FLUSH_MS)
  st.timer.unref?.()
}

/** 逐行派生（旧算法原文语义——侧车建账的唯一读内容路径；撕裂半行计入行数但不参与 seq / ts / kind） */
function scanSessionText(text: string): Omit<SessionListCacheEntry, 'size' | 'mtimeMs'> {
  const lines = text.split('\n').filter((l) => l.trim().length > 0)
  let parentSessionId: string | null = null
  let firstUserText: string | null = null
  let headSeq: number | null = null
  let lastEventAt: number | null = null
  let lastKind: string | null = null
  for (const line of lines) {
    let ev: { seq?: unknown; ts?: unknown; kind?: string; payload?: unknown; meta?: Record<string, unknown> | null } | null = null
    try {
      ev = JSON.parse(line) as { seq?: unknown; ts?: unknown; kind?: string; payload?: unknown; meta?: Record<string, unknown> | null }
    } catch { /* 不可解析行（异常形态）= 该行不计入派生面 */ }
    if (!ev) continue
    if (typeof ev.seq === 'number') headSeq = ev.seq
    if (typeof ev.ts === 'number') lastEventAt = ev.ts
    if (typeof ev.kind === 'string') lastKind = ev.kind
    if (parentSessionId === null && ev.kind === 'system') {
      const first = ev.payload as Record<string, unknown> | null
      if (first?.['type'] === 'session-start' && typeof first['parentSessionId'] === 'string') parentSessionId = first['parentSessionId']
    }
    // 自动标题只认用户亲手写的首条消息——驱动器代写的续轮 / 收尾轮（meta.source）不算
    const driven = ev.meta?.['source'] === 'continuation' || ev.meta?.['source'] === 'wrapup'
    if (firstUserText === null && ev.kind === 'user' && typeof ev.payload === 'string' && !driven) firstUserText = ev.payload
  }
  return {
    eventCount: lines.length,
    updatedAt: lastEventAt,
    headSeq,
    lastKind,
    tailNl: text.length === 0 || text.endsWith('\n'),
    parentSessionId,
    firstUser: firstUserText !== null,
    autoTitle: autoTitleOf(firstUserText),
  }
}

/** 读路径：stat 对拍——命中即返回（不读内容）；漂移即重读该文件重建条目（基准 = 读前的 stat，读期间再变下次再重读） */
function listCacheEntryFor(workspaceRoot: string, sessionId: string, file: string, st: Stats): SessionListCacheEntry {
  const state = listCacheOf(workspaceRoot)
  const hit = state.file.sessions[sessionId]
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
    state.stats.hits++
    return hit
  }
  state.stats.contentReads++
  const entry: SessionListCacheEntry = { ...scanSessionText(readFileSync(file, 'utf8')), size: st.size, mtimeMs: st.mtimeMs }
  state.file.sessions[sessionId] = entry
  markListCacheDirty(workspaceRoot, state)
  return entry
}

/**
 * 写路径同步维护（句柄 sink：store.append(fsync) 之后调用——此刻 stat 即盘面真相）。按行推进
 * 条目，不读文件；追加前盘面 size 与条目基线不符（外部先写过而钩子不知道）= 作废条目，下次列表
 * 重建（禁在陈旧基线上累加）。无条目（冷启动未建账）= 不建——下次列表冷建。
 */
export function noteSessionAppended(workspaceRoot: string, sessionId: string, file: string, line: string, event: SessionEventDTO): void {
  const state = listCacheOf(workspaceRoot)
  const e = state.file.sessions[sessionId]
  if (!e) return
  let st: Stats
  try {
    st = statSync(file)
  } catch {
    delete state.file.sessions[sessionId]
    markListCacheDirty(workspaceRoot, state)
    return
  }
  // store 写入 = line（已带换行则原样，否则补 '\n'）
  const lineBytes = Buffer.byteLength(line, 'utf8') + (line.endsWith('\n') ? 0 : 1)
  if (st.size !== e.size + lineBytes) {
    delete state.file.sessions[sessionId]
    markListCacheDirty(workspaceRoot, state)
    return
  }
  const next: SessionListCacheEntry = { ...e, size: st.size, mtimeMs: st.mtimeMs, tailNl: true }
  if (e.tailNl) {
    next.eventCount = e.eventCount + 1
    next.headSeq = event.seq
    next.updatedAt = event.ts
    next.lastKind = event.kind
    if (e.parentSessionId === null && event.kind === 'system') {
      const first = event.payload as Record<string, unknown> | null
      if (first?.['type'] === 'session-start' && typeof first['parentSessionId'] === 'string') next.parentSessionId = first['parentSessionId']
    }
    const driven = event.meta?.['source'] === 'continuation' || event.meta?.['source'] === 'wrapup'
    if (!e.firstUser && event.kind === 'user' && typeof event.payload === 'string' && !driven) {
      next.firstUser = true
      next.autoTitle = autoTitleOf(event.payload)
    }
  }
  // else：撕裂尾粘行——与半行并成一行，行数不增、seq / ts / kind 不推进（与重读口径一致）
  state.file.sessions[sessionId] = next
  markListCacheDirty(workspaceRoot, state)
}

/** 列表收尾：剪去文件已消失的条目（侧车不无限增长；索引删除态但文件仍在的条目保留——无害）并落盘 */
function pruneListCache(workspaceRoot: string, present: ReadonlySet<string>): void {
  const state = listCacheOf(workspaceRoot)
  for (const sid of Object.keys(state.file.sessions)) {
    if (!present.has(sid)) {
      delete state.file.sessions[sid]
      markListCacheDirty(workspaceRoot, state)
    }
  }
  flushSessionListCache(workspaceRoot, state)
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

/** 会话列表聚合（scanDirs 全扫 + 主档优先去重——冻结原地语义的列表面；索引面仍在工作区 .car/）。
 *  0.31.0 批 F（ZS-17）：逐会话元信息走侧车 stat 对拍（命中不读内容）；收尾剪枝 + 落盘。 */
export function listSessions(workspaceRoot: string, workspaceId: string, plan: SessionStoragePlan): SessionInfo[] {
  assertSafeId('工作区', workspaceId)
  const idx = readSessionIndex(workspaceRoot)
  const seen = new Set<string>()
  const present = new Set<string>()
  const out: SessionInfo[] = []
  for (const dir of plan.scanDirs) {
    if (!existsSync(dir)) continue
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue
      const sid = f.slice(0, -'.jsonl'.length)
      present.add(sid)
      if (seen.has(sid) || idx.sessions[sid]?.deleted) continue
      seen.add(sid)
      out.push(sessionInfo(workspaceRoot, workspaceId, sid, plan, idx))
    }
  }
  pruneListCache(workspaceRoot, present)
  return out.sort((a, b) => b.createdAt - a.createdAt)
}

/** 自动标题长度上限（0.29.0 批 D / ZS-13：首条 user 消息前 ~24 字；空白折成单空格） */
export const AUTO_TITLE_MAX = 24

/**
 * 自动标题派生（0.29.0 批 D / ZS-13）：首条 user 消息文本去首尾空白、空白折叠后截前 ~24 字
 * （ surrogate 对不劈开）；无可用文本 = null（走默认名 defaultSessionTitle——不再显示「未命名会话」）。
 */
export function autoTitleOf(firstUserText: string | null | undefined): string | null {
  const squashed = String(firstUserText ?? '').replace(/\s+/g, ' ').trim()
  if (!squashed) return null
  const chars = Array.from(squashed)
  return chars.length <= AUTO_TITLE_MAX ? squashed : chars.slice(0, AUTO_TITLE_MAX).join('') + '…'
}

// ─────────────────────────────────────────────────────────────────────────────
// 2026-12-21 · 会话命名（用户令：「新建会话执行时需要命名下会话名称，现在一堆都是显示未命名会话，都分不清是哪个」）
//
// 口径：
//  - 无可用标题（新建未发消息 / 只有续轮 / 空白首条）→ 默认名 = 创建时刻本地时间
//    「会话 MM-DD HH:mm:ss」（可区分，不再一律「未命名会话」）；首条 user 消息落链后仍由
//    自动标题（~24 字）接管；
//  - 分叉子链标题 = 父会话**有效标题**（索引标题 ?? 自动标题 ?? 默认名）+ ' ⎇'——旧版把兜底
//    「未命名会话」当父标题持久化进索引（'未命名会话 ⎇…'），子链被锁死无名，此处一并修正；
//  - 旧版占位标题（'未命名会话' / '未命名会话 ⎇…'）读时自愈：按未命名重算派生名 + 保留原 ⎇
//    后缀数（只派生不写回索引）；"未命名会话笔记" 这类正常手工标题不在此列；
//  - 有效标题单点 resolveSessionTitle：列表 / session:open / session:fork / 句柄恢复共用。
// ─────────────────────────────────────────────────────────────────────────────

/** 分叉谱系后缀（D-Z13-4：子会话标题 = 父有效标题 + 该后缀） */
export const FORK_TITLE_SUFFIX = ' ⎇'

/** 旧版占位标题（≤0.32 无标题兜底——产出点已全部改走 resolveSessionTitle；存量索引读时自愈） */
const LEGACY_PLACEHOLDER_TITLE = '未命名会话'

/** 无可用标题时的默认名：按创建时刻（本地时间）生成可区分名「会话 MM-DD HH:mm:ss」 */
export function defaultSessionTitle(createdAt: number): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return '会话'
  const d = new Date(createdAt)
  const p2 = (n: number): string => String(n).padStart(2, '0')
  return `会话 ${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`
}

/** 旧版占位标题 → 谱系后缀数（'未命名会话' = 0；'未命名会话 ⎇ ⎇' = 2）；不是旧版占位形态 = null */
function legacyPlaceholderForks(title: string): number | null {
  if (title === LEGACY_PLACEHOLDER_TITLE) return 0
  if (!title.startsWith(LEGACY_PLACEHOLDER_TITLE + FORK_TITLE_SUFFIX)) return null
  const rest = title.slice(LEGACY_PLACEHOLDER_TITLE.length)
  let n = 0
  while (rest.startsWith(FORK_TITLE_SUFFIX, n * FORK_TITLE_SUFFIX.length)) n++
  return n * FORK_TITLE_SUFFIX.length === rest.length ? n : null
}

export interface ResolvedSessionTitle {
  title: string
  titleAuto: boolean
}

/**
 * 有效标题单点（sessionInfo / session:open / session:fork / buildResumedHandle 共用）：
 *  - 索引有标题（且非旧版占位）= 显式标题（重命名 / 分叉持久化 / 子 Agent 派生）原样用，不标自动；
 *  - 否则派生：自动标题（首条 user 前 ~24 字）优先，无则默认名（创建时刻）；
 *  - 旧版占位读时自愈：重算派生名 + 保留原 ⎇ 后缀数；
 *  - titleAuto 只在「派生自首条 user 消息、且无分叉后缀」时为 true（空白首条 / 默认名不算自动标题）。
 */
export function resolveSessionTitle(entry: SessionIndexEntry | undefined, autoTitle: string | null, createdAt: number): ResolvedSessionTitle {
  const raw = entry?.title
  if (raw !== undefined) {
    const forks = legacyPlaceholderForks(raw)
    if (forks === null) return { title: raw, titleAuto: false }
    const base = autoTitle ?? defaultSessionTitle(createdAt)
    return { title: base + FORK_TITLE_SUFFIX.repeat(forks), titleAuto: autoTitle !== null && forks === 0 }
  }
  return { title: autoTitle ?? defaultSessionTitle(createdAt), titleAuto: autoTitle !== null }
}

/**
 * 会话元信息（列表行数据源）。idx 可选传入（列表路径已读——避免逐会话重读索引文件）。
 * 0.29.0 批 D（ZS-13）：+headSeq / lastEventAt（链尾行）/ pinned / archived（索引）/ 自动标题
 * （索引无标题时由首条 user 消息派生，titleAuto=true；手动重命名写索引标题后不再派生）。
 * 2026-12-21：标题统一走 resolveSessionTitle（默认名兜底 + 旧版占位读时自愈）。
 */
export function sessionInfo(workspaceRoot: string, workspaceId: string, sessionId: string, plan: SessionStoragePlan, idxIn?: SessionIndexFile): SessionInfo {
  const p = plan.fileFor(sessionId)
  if (!existsSync(p)) throw new Error(`CAR-E-DESKTOP: 会话不存在（${sessionId}）`)
  const idx = idxIn ?? readSessionIndex(workspaceRoot)
  const st = statSync(p)
  // 0.31.0 批 F（ZS-17）：整文件读盘数行 → 侧车 stat 对拍（命中不读内容；漂移重读该文件）
  const meta = listCacheEntryFor(workspaceRoot, sessionId, p, st)
  const entry = idx.sessions[sessionId]
  const resolved = resolveSessionTitle(entry, meta.autoTitle, st.birthtimeMs)
  return {
    sessionId,
    workspaceId,
    createdAt: st.birthtimeMs,
    eventCount: meta.eventCount,
    title: resolved.title,
    ...(resolved.titleAuto ? { titleAuto: true } : {}),
    ...(entry?.pinned ? { pinned: true } : {}),
    ...(entry?.archived ? { archived: true } : {}),
    headSeq: meta.headSeq,
    lastEventAt: meta.updatedAt,
    ...(meta.parentSessionId ? { parentSessionId: meta.parentSessionId } : {}),
    // Z-1 延伸（0.15.0 / D-Z15-2）：分叉谱系透传（索引镜像——谱系面板构树数据源；无 = 缺省）
    ...(entry?.forkedFrom ? { forkedFrom: entry.forkedFrom } : {}),
  }
}

// ──────── 0.34.0 P1-6：会话内容搜索（Host 扫链上 user/assistant 正文） ────────

function eventTextOf(kind: string, payload: unknown): string | null {
  if (kind !== 'user' && kind !== 'assistant') return null
  if (typeof payload === 'string') return payload
  if (payload && typeof payload === 'object') {
    const p = payload as { text?: unknown; content?: unknown }
    if (typeof p.text === 'string') return p.text
    if (typeof p.content === 'string') return p.content
  }
  return null
}

export function snippetAround(text: string, query: string, radius = 36): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const lower = flat.toLowerCase()
  const q = query.toLowerCase()
  const at = lower.indexOf(q)
  if (at < 0) return flat.slice(0, radius * 2)
  const start = Math.max(0, at - radius)
  const end = Math.min(flat.length, at + q.length + radius)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

/**
 * 会话内容搜索：扫各会话 JSONL 的 user / assistant 正文（大小写不敏感子串）。
 * 限制：每会话最多 2 条命中、总命中 ≤ 60；跳过已删除会话；坏行跳过不抛（读路径 fail-soft，不影响列表）。
 */
export function searchSessionContents(
  workspaceRoot: string,
  workspaceId: string,
  plan: SessionStoragePlan,
  query: string,
): Array<{ sessionId: string; seq: number; kind: 'user' | 'assistant'; snippet: string }> {
  assertSafeId('工作区', workspaceId)
  const q = String(query ?? '').trim()
  if (q.length === 0) return []
  const needle = q.toLowerCase()
  const idx = readSessionIndex(workspaceRoot)
  const seen = new Set<string>()
  const hits: Array<{ sessionId: string; seq: number; kind: 'user' | 'assistant'; snippet: string }> = []
  const perSession = new Map<string, number>()
  const MAX_HITS = 60
  for (const dir of plan.scanDirs) {
    if (!existsSync(dir)) continue
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue
      const sid = f.slice(0, -'.jsonl'.length)
      if (seen.has(sid) || idx.sessions[sid]?.deleted) continue
      seen.add(sid)
      if (hits.length >= MAX_HITS) return hits
      let text = ''
      try {
        text = readFileSync(join(dir, f), 'utf8')
      } catch {
        continue
      }
      for (const line of text.split('\n')) {
        if (line.trim().length === 0) continue
        let ev: { seq?: unknown; kind?: unknown; payload?: unknown }
        try {
          ev = JSON.parse(line) as { seq?: unknown; kind?: unknown; payload?: unknown }
        } catch {
          continue
        }
        if (typeof ev.kind !== 'string' || typeof ev.seq !== 'number') continue
        const body = eventTextOf(ev.kind, ev.payload)
        if (body === null || !body.toLowerCase().includes(needle)) continue
        const n = perSession.get(sid) ?? 0
        if (n >= 2) break
        perSession.set(sid, n + 1)
        hits.push({ sessionId: sid, seq: ev.seq, kind: ev.kind as 'user' | 'assistant', snippet: snippetAround(body, q) })
        if (hits.length >= MAX_HITS) return hits
      }
    }
  }
  return hits
}
