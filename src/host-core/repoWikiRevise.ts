/**
 * LX-3（随批 A · Q-LX3「仅当前会话链」）· RepoWiki 页修订叙事、链上版本栈与回滚判定（纯函数面）
 *
 * 修的缺陷（LXD-7a）：页正文覆盖写（非原子）、正文不上链——重生成把某页改坏后用户没有任何办法回到上一版，
 * 手工改过的盘页被下一次重生成静默冲掉且链上查不到覆盖前的人工成果。
 *
 * 口径（与 MemoryStore「链即版本库」同构——不借 git 分支）：
 *  - **先上链留底、再原子替换**：每写一页追加一条对象叙事 `repo-wiki/revise`（含覆盖前盘页正文 before 与
 *    新正文 after 全文）成功之后才 tmp+rename；回滚是追加一条 `op:'rollback'` 补偿叙事——**不改写已落链事件**；
 *  - **对象 payload 恒不被模型看见**：内核 `deriveMessages` 对非字符串 payload 的 system 事件直接跳过——版本全文
 *    只占审计链、零上下文占用。`repo-wiki/*` 叙事一律对象 payload，**禁改字符串形态**（否则 24k×2×6 页进上下文）；
 *  - **回滚安全判据**（比 fileRestore 更强——恢复源是链上 payload，不受 LRU 备份淘汰影响）：当前盘页 sha256
 *    必须等于最近一条修订的 afterSha256，否则 = 记录之后又被外部/手工改过 → 默认拒绝（防吞未入链改动）；
 *    初版（before 缺席）不可回滚——不支持「回滚到页不存在」；
 *  - **版本作用域 = 当前会话链**：版本历史与回滚只针对当前打开会话链上记录的修订；不扫其他会话链文件、不建
 *    versions 目录（超界 UI 明示去生成所属会话）；
 *  - **血缘随内容同版本还原**：修订叙事同时记覆盖前 manifest 页条目快照（title / chars / files / focus / sources），
 *    回滚时一并还原——避免「旧正文挂新来源指纹」的错配（LX-4 状态头将建立在其上）。
 */
import { createHash } from 'node:crypto'
import type { RepoWikiPageDTO, RepoWikiPageVerifiedDTO, RepoWikiRevisionRowDTO, WikiPageSourceRefDTO } from '../shared/ipc-contract.ts'

export const REVISE_TYPE = 'repo-wiki/revise'

export type WikiReviseOp = 'initial' | 'regenerate' | 'rollback'

/** 修订前的 manifest 页条目快照（标题 / 字数 / 来源血缘——回滚时一并还原；键缺席 = 该版本无此血缘） */
export interface WikiPageSnapshot {
  title: string
  chars: number
  files?: string[]
  focus?: string
  sources?: WikiPageSourceRefDTO[]
  /** LX-4：核验记录随快照同版本还原（回滚回「已核验过的那份内容」时恢复核验态——sha 不符自然不恢复） */
  verified?: RepoWikiPageVerifiedDTO
}

export interface WikiReviseEvent {
  type: typeof REVISE_TYPE
  runId: string
  pageId: string
  op: WikiReviseOp
  /** 覆盖前盘页正文（initial 缺席） */
  before?: string
  /** 覆盖后盘页正文 */
  after: string
  beforeSha256?: string
  afterSha256: string
  /** 覆盖前的页条目快照（initial 缺席） */
  beforePage?: WikiPageSnapshot
}

/** 链上一条修订记录（叙事 + seq / ts） */
export interface WikiRevision extends WikiReviseEvent {
  seq: number
  ts: number
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

type SnapshotSource = Pick<RepoWikiPageDTO, 'title' | 'chars'> & Partial<Pick<RepoWikiPageDTO, 'files' | 'focus' | 'sources' | 'verified'>>

/** manifest 页条目 → 快照（未触碰的键缺席——禁带 undefined 键；含键 = 该版本有此血缘） */
export function snapshotOfPage(page: SnapshotSource | undefined): WikiPageSnapshot | undefined {
  if (!page) return undefined
  return {
    title: page.title,
    chars: page.chars,
    ...(page.files ? { files: [...page.files] } : {}),
    ...(page.focus !== undefined ? { focus: page.focus } : {}),
    ...(page.sources ? { sources: page.sources.map((s) => ({ id: s.id, path: s.path, sha256: s.sha256 })) } : {}),
    ...(page.verified ? { verified: { pageSha256: page.verified.pageSha256, at: page.verified.at, by: page.verified.by } } : {}),
  }
}

/** 生成写盘用的修订事件：盘上无前版 = initial；覆盖已有页 = regenerate（before 如实取盘上原文——含用户手工改过的） */
export function buildReviseEvent(input: { runId: string; pageId: string; before: string | null; after: string; beforePage?: WikiPageSnapshot }): WikiReviseEvent {
  const afterSha256 = sha256Text(input.after)
  if (input.before == null) return { type: REVISE_TYPE, runId: input.runId, pageId: input.pageId, op: 'initial', after: input.after, afterSha256 }
  return {
    type: REVISE_TYPE,
    runId: input.runId,
    pageId: input.pageId,
    op: 'regenerate',
    before: input.before,
    after: input.after,
    beforeSha256: sha256Text(input.before),
    afterSha256,
    ...(input.beforePage ? { beforePage: input.beforePage } : {}),
  }
}

function isSnapshot(v: unknown): v is WikiPageSnapshot {
  if (v == null || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return typeof o['title'] === 'string' && typeof o['chars'] === 'number'
}

/** 从链事件取某页的修订记录（kind='system' + 对象 payload.type/pageId 匹配；seq 升序；畸形记录跳过） */
export function reviseHistoryOf(events: ReadonlyArray<{ seq: number; ts: number; kind: string; payload: unknown }>, pageId: string): WikiRevision[] {
  const out: WikiRevision[] = []
  for (const e of events) {
    if (e.kind !== 'system' || e.payload == null || typeof e.payload !== 'object') continue
    const p = e.payload as Record<string, unknown>
    if (p['type'] !== REVISE_TYPE || p['pageId'] !== pageId) continue
    const op = p['op']
    if (op !== 'initial' && op !== 'regenerate' && op !== 'rollback') continue
    if (typeof p['runId'] !== 'string' || typeof p['after'] !== 'string' || typeof p['afterSha256'] !== 'string') continue
    const before = typeof p['before'] === 'string' ? p['before'] : undefined
    out.push({
      seq: e.seq,
      ts: e.ts,
      type: REVISE_TYPE,
      runId: p['runId'],
      pageId,
      op,
      ...(before !== undefined ? { before, beforeSha256: sha256Text(before) } : {}),
      after: p['after'],
      afterSha256: p['afterSha256'],
      ...(isSnapshot(p['beforePage']) ? { beforePage: p['beforePage'] } : {}),
    })
  }
  return out.sort((a, b) => a.seq - b.seq)
}

/** 版本历史行（元数据——不含正文；正文另经 revision 取） */
export function historyRowsOf(revisions: ReadonlyArray<WikiRevision>): RepoWikiRevisionRowDTO[] {
  return revisions.map((r) => ({
    seq: r.seq,
    ts: r.ts,
    op: r.op,
    runId: r.runId,
    ...(r.before !== undefined ? { beforeChars: r.before.length, beforeSha256: r.beforeSha256 } : {}),
    afterChars: r.after.length,
    afterSha256: r.afterSha256,
  }))
}

/** 页标题：首个以 `# ` 开头的行（≤60 字符）；无 = null */
export function pageTitleOf(md: string): string | null {
  for (const line of md.split('\n')) {
    if (line.startsWith('# ')) {
      const t = line.slice(2).trim()
      return t.length > 0 ? t.slice(0, 60) : null
    }
  }
  return null
}

export type RollbackPlan = { ok: true; target: WikiRevision; targetMd: string; noop: boolean } | { ok: false; error: string }

/**
 * 盘页内容是否**全部有链上留底**：等于最近一条修订的 after（写入已落盘），或等于其 before
 * （最近一次写入未落盘 / 被原样还原到修订前）——两种状态下覆盖盘页都不会丢未入链内容。
 */
export function diskIsRecorded(revisions: ReadonlyArray<WikiRevision>, currentSha256: string | null): boolean {
  const last = revisions[revisions.length - 1]
  if (!last || currentSha256 == null) return false
  return currentSha256 === last.afterSha256 || currentSha256 === last.beforeSha256
}

/**
 * 回滚判定（纯函数）：数据源 = 当前会话链上该页修订记录（seq 升序）+ 当前盘页正文。
 * 目标 = `fromSeq` 那条修订的 before（「还原到此版」= 恢复该次修订之前的版本）。
 * 盘页既不等于最近修订的 after 也不等于其 before = 记录之后又被外部 / 手工改过 → 拒绝覆盖。
 */
export function planRollback(revisions: ReadonlyArray<WikiRevision>, fromSeq: number, currentMd: string | null): RollbackPlan {
  if (revisions.length === 0) {
    return { ok: false, error: 'CAR-E-DESKTOP: 当前会话链上没有该页的修订记录——页版本历史记录在生成它的会话链上，请切换到对应会话操作' }
  }
  const target = revisions.find((r) => r.seq === fromSeq)
  if (!target) return { ok: false, error: `CAR-E-DESKTOP: 目标修订不存在（seq ${fromSeq}）——请刷新版本历史后重试` }
  if (target.before === undefined) {
    return { ok: false, error: 'CAR-E-DESKTOP: 该修订是页面的初版（之前没有更早版本）——无法回滚到「页不存在」' }
  }
  if (currentMd == null) return { ok: false, error: 'CAR-E-DESKTOP: 页文件缺失——请重新生成 RepoWiki' }
  const curSha = sha256Text(currentMd)
  if (!diskIsRecorded(revisions, curSha)) {
    return { ok: false, error: 'CAR-E-DESKTOP: 页面在记录后被外部修改——请先导出备份或重新生成（拒绝覆盖未入链的改动）' }
  }
  if (curSha === target.beforeSha256) return { ok: true, target, targetMd: target.before, noop: true }
  return { ok: true, target, targetMd: target.before, noop: false }
}

/**
 * 回滚后的 manifest 页条目：有快照 = 标题与血缘一并还原；无快照 = 标题取正文首行、血缘缺席（不编造）。
 * LX-4：核验态仅在记录绑定「回滚目标正文 sha256」时携带（快照内或当前条目里匹配到才写——sha 不符不恢复）。
 */
export function pageEntryAfterRollback(current: RepoWikiPageDTO, targetMd: string, snapshot: WikiPageSnapshot | undefined): RepoWikiPageDTO {
  const targetSha = sha256Text(targetMd)
  const verified = [snapshot?.verified, current.verified].find((v) => v != null && v.pageSha256 === targetSha)
  const vKey = verified ? { verified: { pageSha256: verified.pageSha256, at: verified.at, by: verified.by } } : {}
  if (snapshot) {
    return {
      id: current.id,
      title: snapshot.title,
      chars: targetMd.length,
      ...(snapshot.files ? { files: [...snapshot.files] } : {}),
      ...(snapshot.focus !== undefined ? { focus: snapshot.focus } : {}),
      ...(snapshot.sources ? { sources: snapshot.sources.map((s) => ({ id: s.id, path: s.path, sha256: s.sha256 })) } : {}),
      ...vKey,
    }
  }
  return { id: current.id, title: pageTitleOf(targetMd) ?? current.title, chars: targetMd.length, ...vKey }
}
