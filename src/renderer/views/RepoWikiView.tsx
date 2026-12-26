import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { MdBody } from '../MdBody'
import type {
  RepoWikiHistoryDTO,
  RepoWikiManifestDTO,
  RepoWikiPageDTO,
  RepoWikiPush,
  RepoWikiRevisionDTO,
  WorkspaceInfo,
} from '../../shared/ipc-contract'
import { collapseDiff, lineDiff } from '../line-diff'

/**
 * T-RW RepoWiki 视图（原型 v-repowiki 复刻 · CAR 全程本地化重构）
 *
 * 口径：
 *  - **生成 = 宿主编排**（扫描 fs_read 同管线 → LLM 大纲 → 逐页 LLM → 落盘
 *    userData/repo-wiki/<workspaceId>/——零上传、.git/node_modules/拒绝路径出厂排除）；
 *  - **落链承载 = 该工作区活跃会话**（D-46②——无会话 = 生成禁用 + 提示）；随时可停；
 *  - 进度经 push:repo-wiki（workspaceId 过滤——多工作区并行互不阻塞）；
 *  - 页面正文 = repoWikiGet 随 manifest 返回（≤6 页全量可承受），md 渲染 = marked + DOMPurify
 *    （FileViewer 同款）；与仓库内 CLAUDE.md/AGENTS.md 互补（人读 ≠ 模型读）；
 *  - LiveX-Wiki 随批 A：页级来源血缘（LX-1：files / focus / sources 随 manifest 持久化）；滞后报告 = 真实变更
 *    映射两组分列——受影响页面 / 未归入任何页的变更（LX-2；覆盖缺口只报事实，不推断无影响）；页版本历史
 *    与回滚（LX-3：每次覆盖先上链留底再原子替换——回滚 = 追加 rollback 叙事，仅当前会话链）。
 */

const fmtTime = (ts: number): string => new Date(ts).toLocaleString()

const RUN_STEPS = new Set(['scan', 'outline', 'page', 'write'])

const REVISE_OP_LABEL: Record<RepoWikiRevisionDTO['op'], string> = {
  initial: '初版写入',
  regenerate: '重新生成（覆盖前版）',
  rollback: '回滚（还原到某次修订前）',
}

/** LX-1：页来源血缘提示（files / focus 随 manifest 持久化；旧版页无来源清单如实提示——不编造） */
const pageTip = (p: RepoWikiPageDTO): string => {
  const focus = p.focus ? `侧重：${p.focus}\n` : ''
  if (p.files && p.files.length > 0) return `${focus}来源（${p.files.length}）：\n${p.files.join('\n')}`
  if (p.files) return `${focus}本页未绑定来源文件`
  return '本页无来源清单（旧版生成）——重新生成后可获得页级来源与精确滞后'
}

/** LX-2：滞后口径标注（git 口径 / 回退估算 / 非 git 估算——如实标注来源，不把估算说成精确） */
function staleSourceLabel(d: NonNullable<RepoWikiManifestDTO['staleDetail']>): string {
  if (d.source === 'git-diff') return 'git 口径：提交间 diff + 未提交修改'
  return d.fallback ? '回退口径：git 不可用，按 size/mtime 估算' : '估算口径：非 git 工作区'
}

/**
 * LX-2（随批 A · Q-LX2「改成真实变更集」）：滞后报告两组分列——受影响页面（页级来源命中）/ 未归入任何页的
 * 变更与新增文件（覆盖缺口）。地图外清单只报告事实：不在来源清单 ≠ 无影响——文案固定明示须人工判断。
 */
function StaleReport({ m, onStatus, onFail }: { m: RepoWikiManifestDTO; onStatus: (s: string) => void; onFail: (e: unknown) => void }): ReactElement {
  const d = m.staleDetail!
  const staleCount = m.stale?.files.length ?? 0
  const unmappedCount = d.unmappedFiles.length
  if (staleCount === 0 && unmappedCount === 0) return <></>
  const copyReport = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(JSON.stringify({ workspaceId: m.workspaceId, generatedAt: m.generatedAt, stale: m.stale, staleDetail: d }, null, 2))
      onStatus('滞后报告 JSON 已复制（仅路径与计数，不含文件内容）')
    } catch (e) {
      onFail(e)
    }
  }
  return (
    <div className="rw-stale" data-testid="rw-stale">
      <div className="rw-stale-head">
        <span className="tag err">
          {staleCount > 0
            ? `⏳ 滞后：${staleCount} 个来源文件已变更或删除（${staleSourceLabel(d)}）——文档可能滞后于代码`
            : `⚠ 地图外变更：${unmappedCount} 个文件变更 / 新增未归入任何页（${staleSourceLabel(d)}）`}
        </span>
        <button className="mini" onClick={() => void copyReport()} title="复制滞后报告 JSON（路径与计数——不含文件内容）">
          ⧉ 复制滞后报告
        </button>
      </div>
      {d.affectedPages.length > 0 && (
        <div className="rw-stale-group" data-testid="rw-stale-pages">
          <div className="rw-stale-title">受影响的页面（{d.affectedPages.length}）</div>
          <ul className="rw-stale-list">
            {d.affectedPages.map((p) => (
              <li key={p.id}>
                <b>{p.title}</b> <code className="mono">{p.id}</code>
                {p.contentConfirmed && <span className="dim2"> · 内容已确认变更</span>}
                <ul>
                  {p.changedSources.map((f) => (
                    <li key={f}>
                      <code className="mono">{f}</code>
                    </li>
                  ))}
                  {p.deletedSources.map((f) => (
                    <li key={`del-${f}`}>
                      <code className="mono">{f}</code> <span className="dim2">（已删除）</span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </div>
      )}
      {unmappedCount > 0 && (
        <div className="rw-stale-group" data-testid="rw-stale-unmapped">
          <div className="rw-stale-title">
            未归入任何页的变更 / 新增文件（{unmappedCount}
            {d.untrackedTruncated ? '——清单已截断' : ''}）
          </div>
          <ul className="rw-stale-list">
            {d.unmappedFiles.map((f) => (
              <li key={f}>
                <code className="mono">{f}</code>
                {d.addedFiles.includes(f) ? <span className="dim2"> （新增）</span> : null}
              </li>
            ))}
          </ul>
          <div className="dim2 rw-stale-note">这些变更不在现有页面来源清单中——可能是新模块或未建模依赖；请人工判断是否需要补充文档，不代表其无影响</div>
        </div>
      )}
      {d.missingPageSources && (
        <div className="dim2 rw-stale-note">
          有 {d.missingPageSourceCount} 页无来源清单（旧版生成）——重新生成一次可获得页级精确滞后
        </div>
      )}
      {d.untrackedTruncated && <div className="dim2 rw-stale-note">新增 / 未跟踪文件清单可能不完整（git 展开或目录扫描触及上限）</div>}
      {d.clearedCount > 0 && <div className="dim2 rw-stale-note">另有 {d.clearedCount} 个文件仅时间戳变化（内容未变，经 sha256 对拍已排除）</div>}
    </div>
  )
}

/** LX-3：单条修订的行级改动（修订前 → 修订后；line-diff 同上限 fail-visible） */
function RevisionDiff({ rev, onClose }: { rev: RepoWikiRevisionDTO; onClose: () => void }): ReactElement {
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set())
  const diff = useMemo(() => lineDiff(rev.before ?? '', rev.after), [rev])
  const items = useMemo(() => (diff?.ok ? collapseDiff(diff.rows, 3) : []), [diff])
  return (
    <div className="diff-view rw-diff" data-testid="rw-revision-diff" data-seq={rev.seq}>
      <div className="diff-head">
        <span className="dim">
          改动对比 · seq {rev.seq} · {REVISE_OP_LABEL[rev.op]}（修订前 → 修订后）
        </span>
        <button className="mini" onClick={onClose}>
          关闭
        </button>
      </div>
      {rev.before == null && <p className="diff-note warn">初版写入——修订前没有内容；下方为全部新增行。</p>}
      {diff.ok ? (
        <>
          <div className="diff-stats" data-testid="rw-revision-stats">
            <span className="diff-add">+{diff.added}</span>
            <span className="diff-del">−{diff.removed}</span>
            <span className="dim">
              共 {diff.aLines} 行 → {diff.bLines} 行
              {diff.added + diff.removed === 0 ? ' · 两侧内容一致' : ''}
            </span>
          </div>
          <div className="diff-body">
            {items.map((it, idx) =>
              it.type === 'gap' ? (
                <button key={`gap-${idx}`} className="diff-gap" onClick={() => setExpanded((s) => new Set(s).add(idx))}>
                  ⋯ {it.count} 行未改（点击展开）
                </button>
              ) : (
                <div key={`${it.type}-${it.a ?? 'x'}-${it.b ?? 'x'}-${idx}`} className={`diff-row ${it.type}`}>
                  <span className="diff-ln">{it.a ?? ''}</span>
                  <span className="diff-ln">{it.b ?? ''}</span>
                  <pre className="diff-text">{it.text === '' ? ' ' : it.text}</pre>
                </div>
              ),
            )}
          </div>
        </>
      ) : (
        <p className="diff-note warn" data-testid="rw-revision-limited">
          改动超过 diff 上限（{diff.limitLines} 行 / 200KB）：修订前 {diff.aLines} 行，修订后 {diff.bLines} 行——只给统计，不做逐行比对。
        </p>
      )}
    </div>
  )
}

export function RepoWikiView({
  workspaces,
  selected,
  openId,
  onStatus,
  onFail,
  wikiActiveRefs,
  onWikiRefToggle,
}: {
  workspaces: WorkspaceInfo[]
  selected: WorkspaceInfo | null
  /** 当前打开会话所属上下文（生成落链承载判定——需要 openId 存在） */
  openId: string | null
  onStatus: (s: string) => void
  onFail: (e: unknown) => void
  /** RW-2：当前会话活跃页面引用集（refId = wiki:<pageId>——App 链序镜像） */
  wikiActiveRefs: string[]
  /** RW-2：页面引用切换（选中即落链 add / 撤销落 remove 补偿） */
  onWikiRefToggle: (pageId: string) => void
}) {
  const [manifests, setManifests] = useState<Record<string, RepoWikiManifestDTO>>({})
  const [progress, setProgress] = useState<Record<string, RepoWikiPush>>({})
  const [activePage, setActivePage] = useState<string | null>(null)
  const [busyWs, setBusyWs] = useState<string | null>(null)
  // RW-2（v0.19 C1）：知识回流开关（per-workspace——缺省关 deny-by-default；null = 未加载）
  const [backflowOn, setBackflowOn] = useState<boolean | null>(null)
  // LX-5（随批 B）：AI 按需只读知识工具开关（独立于回流开关——缺省关；null = 未加载）
  const [knowledgeToolOn, setKnowledgeToolOn] = useState<boolean | null>(null)
  // LX-4（随批 B）：人工回源核验进行态
  const [verifying, setVerifying] = useState(false)
  // LX-3（随批 A · Q-LX3「仅当前会话链」）：当前页版本历史 + 改动对比 + 回滚进行态
  const [history, setHistory] = useState<RepoWikiHistoryDTO | null>(null)
  const [histError, setHistError] = useState<string | null>(null)
  const [histDiff, setHistDiff] = useState<RepoWikiRevisionDTO | null>(null)
  const [rolling, setRolling] = useState(false)

  const loadManifest = async (wid: string): Promise<void> => {
    try {
      const m = await window.car.repoWikiGet(wid)
      setManifests((prev) => {
        const next = { ...prev }
        if (m) next[wid] = m
        else delete next[wid]
        return next
      })
    } catch (e) {
      onFail(e)
    }
  }

  // RW-2 + LX-5：回流开关 / 知识工具开关随选中工作区加载（per-workspace store——缺省双关）
  useEffect(() => {
    if (!selected) {
      setBackflowOn(null)
      setKnowledgeToolOn(null)
      return
    }
    let cancelled = false
    void window.car
      .repoWikiSettingsGet(selected.id)
      .then((st) => {
        if (cancelled) return
        setBackflowOn(st.backflowEnabled)
        setKnowledgeToolOn(st.knowledgeToolEnabled)
      })
      .catch(() => {
        if (cancelled) return
        setBackflowOn(null)
        setKnowledgeToolOn(null)
      })
    return () => {
      cancelled = true
    }
  }, [selected])

  const toggleBackflow = async (on: boolean): Promise<void> => {
    if (!selected) return
    try {
      const st = await window.car.repoWikiSettingsSet(selected.id, { backflowEnabled: on })
      setBackflowOn(st.backflowEnabled)
      onStatus(
        on
          ? `知识回流已开启（${selected.name}）——00 总览页随会话固定注入（repo-wiki 注入行落链可查；改设置已开会话下一 turn 生效）`
          : '知识回流已关闭——下一 turn 起零新增注入（已注入行 append-only 留痕，压缩折叠后自然出上下文）',
      )
    } catch (e) {
      onFail(e)
    }
  }

  // LX-5：AI 按需只读知识工具开关（独立于回流开关——推 vs 自取；部分更新不碰回流键）
  const toggleKnowledgeTool = async (on: boolean): Promise<void> => {
    if (!selected) return
    try {
      const st = await window.car.repoWikiSettingsSet(selected.id, { knowledgeToolEnabled: on })
      setKnowledgeToolOn(st.knowledgeToolEnabled)
      onStatus(
        on
          ? `知识工具已开启（${selected.name}）——模型可按需调用 knowledge_read 读取本工作区 RepoWiki 在册页 / 白盒记忆（不自动注入；已开会话立即生效）`
          : '知识工具已关闭——knowledge_read 立即从工具面摘除，授权门同步拒绝（fail-closed）',
      )
    } catch (e) {
      onFail(e)
    }
  }

  useEffect(() => {
    for (const w of workspaces) void loadManifest(w.id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaces])

  // 进度订阅（workspaceId 过滤——多工作区并行各自成行）
  useEffect(() => {
    return window.car.onRepoWiki((p: RepoWikiPush) => {
      setProgress((prev) => ({ ...prev, [p.workspaceId]: p }))
      if (p.step === 'done' || p.step === 'aborted' || p.step === 'error') {
        void loadManifest(p.workspaceId)
        if (p.step === 'done') onStatus(`RepoWiki 已生成——${p.message}（repo-wiki/done 落链）`)
        else if (p.step === 'error') onStatus(`RepoWiki 生成失败：${p.error ?? p.message}`)
        else onStatus('RepoWiki 生成已停止（随时可停）')
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const generating = (wid: string): boolean => {
    const p = progress[wid]
    return p != null && RUN_STEPS.has(p.step)
  }
  const selManifest = selected ? (manifests[selected.id] ?? null) : null
  const selProgress = selected ? (progress[selected.id] ?? null) : null
  const pages = selManifest?.pages ?? []
  const currentMd = selManifest && activePage ? (pages.find((p) => p.id === activePage)?.md ?? null) : null
  const activeMeta = selManifest && activePage ? (pages.find((p) => p.id === activePage) ?? null) : null

  // LX-3：版本历史随「工作区 / 当前页 / 当前会话 / manifest」加载（生成、回滚都会换 manifest → 自动刷新）
  useEffect(() => {
    setHistDiff(null)
    if (!selected || !activePage || !openId) {
      setHistory(null)
      setHistError(null)
      return
    }
    let cancelled = false
    void window.car
      .repoWikiHistory(selected.id, openId, activePage)
      .then((h) => {
        if (cancelled) return
        setHistory(h)
        setHistError(null)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setHistory(null)
        setHistError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [selected, activePage, openId, selManifest])

  const canRollback =
    !!openId && !!history && history.writable && history.pristine && !rolling && !(selProgress && generating(selected?.id ?? ''))
  const rollbackTip = !openId
    ? '需要打开该工作区的会话——版本历史记录在会话链上'
    : !history
      ? '版本历史未加载'
      : !history.writable
        ? '只读回放会话不可回滚——打开该会话（链完整即恢复可续写）后操作'
        : !history.pristine
          ? '页面在记录后被外部修改——回滚已禁用（防覆盖未入链改动）。可先导出备份或重新生成'
          : '把盘页还原到这次修订之前的版本（当前正文先留底到会话链——可再撤销）'

  // LX-4：人工回源核验（pageSha256 = 当前渲染页正文 sha——TOCTOU 对拍入参；页文变了要刷新后重核）
  const verifiedNow = !!(activeMeta?.verified && activeMeta.sha256 && activeMeta.verified.pageSha256 === activeMeta.sha256)
  const verifyTip = !openId
    ? '需要打开该工作区的会话（核验记录 repo-wiki/verify 落在会话链上）'
    : verifiedNow
      ? '当前页修订已标记人工核验（页文任何改动后自动失效，需重新核验）'
      : '确认你已对照当前代码核验过本页内容——链上落 repo-wiki/verify + manifest 页级 verified（绑定当前页 sha256）'
  const doVerify = async (): Promise<void> => {
    if (!selected || !openId || !activePage || !activeMeta || !activeMeta.sha256) return
    try {
      setVerifying(true)
      const r = await window.car.repoWikiVerify(selected.id, openId, activePage, activeMeta.sha256)
      onStatus(
        `RepoWiki 页「${activeMeta.title}」已标记人工核验（${r.by}@${r.at}，针对当前页修订 ${r.pageSha256.slice(0, 8)}——verify 叙事 seq ${r.seq}）`,
      )
      await loadManifest(selected.id)
    } catch (e) {
      onFail(e)
    } finally {
      setVerifying(false)
    }
  }

  const showRevision = async (seq: number): Promise<void> => {
    if (!selected || !openId || !activePage) return
    try {
      setHistDiff(await window.car.repoWikiRevision(selected.id, openId, activePage, seq))
    } catch (e) {
      onFail(e)
    }
  }

  // 回滚：二次确认 → 宿主先上链（rollback 补偿叙事）再原子写回；成功后刷新 manifest（页正文与血缘同版本还原）
  const doRollback = async (seq: number): Promise<void> => {
    if (!selected || !openId || !activePage || !activeMeta) return
    if (
      !window.confirm(
        `把 RepoWiki 页「${activeMeta.title}」还原到 seq ${seq} 这次修订之前的版本？\n\n· 当前盘页正文先留底到会话链（repo-wiki/revise rollback 叙事）——可再撤销\n· 盘页内容与来源血缘（files / focus / sources）一并回到该版本`,
      )
    ) {
      return
    }
    try {
      setRolling(true)
      const r = await window.car.repoWikiRollback(selected.id, openId, activePage, seq)
      onStatus(
        `RepoWiki 页「${r.title}」已还原到 seq ${r.fromSeq} 修订前版本（${r.chars} 字符 · rollback 叙事 seq ${r.seq}——append-only，可再撤销）`,
      )
      setHistDiff(null)
      await loadManifest(selected.id)
    } catch (e) {
      onFail(e)
    } finally {
      setRolling(false)
    }
  }

  const generate = async (w: WorkspaceInfo): Promise<void> => {
    if (!openId) {
      onFail(new Error('生成 RepoWiki 需要打开该工作区的会话（落链承载 = 活跃会话，D-46②）——先在侧栏打开/新建会话'))
      return
    }
    try {
      setBusyWs(w.id)
      const r = await window.car.repoWikiGenerate(w.id, openId)
      onStatus(`RepoWiki 生成已发起（${r.runId}）——进度见本页（随时可停止）`)
    } catch (e) {
      onFail(e)
    } finally {
      setBusyWs(null)
    }
  }

  const stop = async (wid: string): Promise<void> => {
    try {
      await window.car.repoWikiStop(wid)
      onStatus('已发停止信号——生成在当前步完成后中止（随时可停）')
    } catch (e) {
      onFail(e)
    }
  }

  // C2（RW-4 · Q-R4）：导出（main 侧目录对话框 → 宿主白名单写盘 + repo-wiki/export 落链；共享 = 用户自行 push）
  const exportWiki = async (wid: string): Promise<void> => {
    if (!openId) {
      onFail(new Error('导出 RepoWiki 需要打开该工作区的会话（落链承载 = 活跃会话）——先在侧栏打开/新建会话'))
      return
    }
    try {
      const r = await window.car.repoWikiExport(wid, openId)
      if (!r.ok) {
        onStatus('已取消导出（未选目录）')
        return
      }
      onStatus(`RepoWiki 已导出 ${r.fileCount} 件 → ${r.dir}（repo-wiki/export 落链；共享 = 自行 push，零自动上传）`)
    } catch (e) {
      onFail(e)
    }
  }

  return (
    <section className="card viewcard">
      <h2>RepoWiki</h2>
      <p className="dim">
        工作区级本地仓库文档：扫描（fs_read 同管线——脱敏/截断/拒绝路径排除）→ LLM 大纲（≤6 页）→ 逐页生成 →
        落盘 <code className="mono">userData/repo-wiki/</code>。<b>全程本地，零上传</b>；生成落当前会话审计链
        （repo-wiki/scan|outline|page|done）+ usage 计量；随时可停。
      </p>

      {/* 生成卡（当前选中工作区） */}
      {selected && (
        <div className="rw-gen">
          <div className="rw-gen-head">
            <b>◈ {selected.name}</b>
            {selManifest ? (
              <span className="dim">
                已生成 {selManifest.pages.length} 页 · {fmtTime(selManifest.generatedAt)}
                {selManifest.usage ? ` · usage in ${selManifest.usage.input}/out ${selManifest.usage.output}` : ''}
              </span>
            ) : (
              <span className="dim">未生成——生成全程本地，零上传</span>
            )}
          </div>
          {/* RW-2（v0.19 C1）：知识回流引用开关（显式开关缺省关——D-46 修订版口径：固定摘要 + 显式引用 + 落链，非召回式） */}
          <div className="row wrap" style={{ marginTop: 4 }}>
            <label className="inline">
              <input
                type="checkbox"
                checked={backflowOn === true}
                disabled={backflowOn === null}
                onChange={(e) => void toggleBackflow(e.target.checked)}
              />
              知识回流引用开关（RW-2 · 缺省关）——开启后 00 总览页固定注入本工作区会话（每轮落链可查；页缺失零注入）
            </label>
            {/* LX-5（随批 B）：AI 按需只读知识工具开关（独立于回流开关：回流 = 宿主推，本开关 = 模型按需自取） */}
            <label
              className="inline"
              title="与「知识回流引用开关」的区别：回流 = 宿主把 00 总览固定推给模型（自动注入）；本开关 = 模型按需调用 knowledge_read 自取（仅当前工作区 RepoWiki 在册页与白盒记忆，不自动注入）。缺省关；开启/关闭对已开会话立即生效"
            >
              <input
                type="checkbox"
                data-testid="rw-knowledge-tool-toggle"
                checked={knowledgeToolOn === true}
                disabled={knowledgeToolOn === null}
                onChange={(e) => void toggleKnowledgeTool(e.target.checked)}
              />
              允许 AI 按需读取知识（工具调用，不自动注入）
            </label>
          </div>
          {/* C1（RW-5 · Q-R1）+ LX-2（Q-LX2）：滞后检测——读取时确定性计算（零 LLM 零副作用）。
              宿主出 staleDetail = 真实变更映射两组分列（git 提交间 diff + 未提交修改 + 新增文件 + sha256 对拍）；
              旧宿主只有 stale.files 时沿用单列清单。重生成后自动消隐 */}
          {selManifest?.staleDetail ? (
            <StaleReport m={selManifest} onStatus={onStatus} onFail={onFail} />
          ) : (
            selManifest?.stale &&
            selManifest.stale.files.length > 0 && (
              <div className="rw-stale">
                <span className="tag err">
                  ⏳ 滞后：{selManifest.stale.files.length} 文件已变更{selManifest.stale.estimated ? '（估算口径）' : ''}——文档可能滞后于代码
                </span>
                <details>
                  <summary className="dim2">变更清单</summary>
                  <ul className="rw-stale-list">
                    {selManifest.stale.files.map((f) => (
                      <li key={f}>
                        <code className="mono">{f}</code>
                      </li>
                    ))}
                  </ul>
                </details>
              </div>
            )
          )}
          {selProgress && generating(selected.id) && (
            <div className="rw-progress">
              <div className="rw-bar">
                <div className="rw-fill" style={{ width: `${selProgress.pct}%` }} />
              </div>
              <div className="dim">
                {selProgress.message}
                {selProgress.pct > 0 ? `（${selProgress.pct}%）` : ''}
              </div>
            </div>
          )}
          <div className="mem-ops">
            <button
              className="btn primary"
              disabled={!openId || busyWs === selected.id || generating(selected.id)}
              onClick={() => void generate(selected)}
              title={openId ? '扫描→大纲→逐页→本地落盘（落当前会话链 + usage 计量）' : '需要打开该工作区的会话（落链承载）'}
            >
              {selManifest ? '↻ 重新生成' : '⬡ 生成 RepoWiki'}
            </button>
            {generating(selected.id) && (
              <button className="btn danger" onClick={() => void stop(selected.id)}>
                ■ 停止
              </button>
            )}
            {selManifest && (
              <button
                className="btn"
                disabled={!openId || generating(selected.id)}
                onClick={() => void exportWiki(selected.id)}
                title="另存对话框选目标目录 → pages/*.md + manifest 副本（白名单写盘；共享 = 自行 push）"
              >
                ⇩ 导出
              </button>
            )}
            {!openId && <span className="dim">⚠ 生成需要打开该工作区的会话（落链承载）——先在侧栏打开/新建会话</span>}
          </div>
        </div>
      )}

      {/* 页面树 + 正文双栏 */}
      {selManifest && pages.length > 0 && (
        <div className="rw-body">
          <div className="rw-tree">
            {pages.map((p) => (
              <div key={p.id} style={{ display: 'flex', alignItems: 'stretch', gap: 4 }}>
                <button
                  className={`rw-page${activePage === p.id ? ' sel' : ''}`}
                  style={{ flex: 1 }}
                  onClick={() => setActivePage(p.id)}
                  title={pageTip(p)}
                >
                  <code className="mono">{p.id}</code> {p.title}
                  <small className="dim2"> {p.chars} 字符{p.files?.length ? ` · ${p.files.length} 来源` : ''}</small>
                </button>
                {/* RW-2：页面显式引用钮（选中即落链；@引用 = 用户显式动作，零自动召回） */}
                <button
                  className="mini"
                  style={{ alignSelf: 'center', whiteSpace: 'nowrap' }}
                  disabled={!openId}
                  title={wikiActiveRefs.includes(`wiki:${p.id}`) ? '撤销页面引用（remove 补偿事件落链）' : '引用本页到当前会话（显式引用——选中即落链，下一 turn 注入）'}
                  onClick={() => onWikiRefToggle(p.id)}
                >
                  {wikiActiveRefs.includes(`wiki:${p.id}`) ? '✓ 已引用' : '@引用'}
                </button>
              </div>
            ))}
          </div>
          <div className="rw-content">
            {/* LX-4（随批 B）：人工回源核验条——逐页核验（不提供一键全部核验）；绑定当前页 sha256，页文一变自动失效 */}
            {activeMeta && (
              <div className="row wrap" data-testid="rw-verify-bar" style={{ alignItems: 'center', marginBottom: 6 }}>
                {verifiedNow ? (
                  <span className="fv-badge" data-testid="rw-verified-badge">
                    ✓ 已核验 · {activeMeta.verified!.by}@{activeMeta.verified!.at}
                  </span>
                ) : (
                  <span className="dim2">未人工核验（机器生成）</span>
                )}
                <button
                  className="mini"
                  data-testid="rw-verify-btn"
                  disabled={!openId || !activeMeta.sha256 || verifying || verifiedNow}
                  title={verifyTip}
                  onClick={() => void doVerify()}
                >
                  {verifiedNow ? '✓ 已对照代码核验' : '标记已核验（已对照代码核验）'}
                </button>
                {!openId && <span className="dim">需要打开会话（核验记录落会话链）</span>}
              </div>
            )}
            {currentMd != null ? (
              <MdBody className="fv-md rw-md" html={DOMPurify.sanitize(marked.parse(currentMd, { async: false }))} />
            ) : (
              <p className="dim">选择左侧页面查看正文。</p>
            )}
            {/* LX-3：页版本历史（仅当前会话链）——每次覆盖先上链留底；回滚 = 追加 rollback 叙事（append-only） */}
            {activeMeta && (
              <details className="rw-hist" data-testid="rw-history">
                <summary className="rw-hist-sum">
                  版本历史（当前会话链）{history ? ` · ${history.rows.length} 条修订` : ''}
                  {history && !history.pristine && <span className="fv-badge warn"> 盘页已被外部修改</span>}
                </summary>
                <div className="rw-hist-body">
                  {!openId && (
                    <p className="dim">需要打开该工作区的会话——页版本记录在该会话链上（repo-wiki/revise 叙事）。</p>
                  )}
                  {openId && histError != null && <p className="fv-err">{histError}</p>}
                  {openId && history && !history.writable && (
                    <p className="dim">只读回放会话：历史可查看，回滚不可用——打开该会话（链完整即恢复可续写）后可操作。</p>
                  )}
                  {openId && history && !history.pristine && (
                    <p className="diff-note warn" data-testid="rw-history-dirty">
                      页面在记录后被外部修改——回滚已禁用（防覆盖未入链的改动）。可先导出备份，或重新生成。
                    </p>
                  )}
                  {openId && history && history.rows.length === 0 && (
                    <p className="dim">本会话链上没有该页的修订记录——版本历史只覆盖生成它的会话链（切到对应会话可查看 / 回滚）。</p>
                  )}
                  {history && history.rows.length > 0 && (
                    <table className="mtable">
                      <thead>
                        <tr>
                          <th>seq</th>
                          <th>修订</th>
                          <th>时间</th>
                          <th>字符</th>
                          <th>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {history.rows.map((r) => (
                          <tr key={r.seq}>
                            <td>
                              <code className="mono">{r.seq}</code>
                            </td>
                            <td>{REVISE_OP_LABEL[r.op]}</td>
                            <td className="dim2">{fmtTime(r.ts)}</td>
                            <td>{r.beforeChars != null ? `${r.beforeChars} → ${r.afterChars}` : `初版 ${r.afterChars}`}</td>
                            <td>
                              <span className="mem-ops">
                                <button className="mini" onClick={() => void showRevision(r.seq)} title="这次修订改了什么（修订前 → 修订后）">
                                  查看改动
                                </button>
                                {r.beforeChars != null ? (
                                  <button
                                    className="mini danger"
                                    disabled={!canRollback}
                                    title={rollbackTip}
                                    data-testid={`rw-rollback-${r.seq}`}
                                    onClick={() => void doRollback(r.seq)}
                                  >
                                    {rolling ? '还原中…' : '还原到修订前'}
                                  </button>
                                ) : (
                                  <span className="dim2" title="初版之前没有更早版本——不支持回滚到「页不存在」">
                                    初版不可回滚
                                  </span>
                                )}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  {histDiff && <RevisionDiff rev={histDiff} onClose={() => setHistDiff(null)} />}
                </div>
              </details>
            )}
          </div>
        </div>
      )}

      {/* 全部工作区 · 独立生成入口（并行互不阻塞——workspace 级 in-flight） */}
      {workspaces.length > 0 && (
        <table className="mtable rw-ws">
          <thead>
            <tr>
              <th>工作区</th>
              <th>状态</th>
              <th>上次生成</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {workspaces.map((w) => {
              const m = manifests[w.id]
              const gen = generating(w.id)
              const p = progress[w.id]
              return (
                <tr key={w.id}>
                  <td>
                    {w.name}
                    {selected?.id === w.id && <span className="dim2">（当前）</span>}
                  </td>
                  <td>{gen ? <span className="rw-running">{p?.message ?? '生成中…'}</span> : m ? `已生成 ${m.pages.length} 页` : '未生成'}</td>
                  <td className="dim2">{m ? fmtTime(m.generatedAt) : '—'}</td>
                  <td>
                    <span className="mem-ops">
                      <button className="mini" disabled={!openId || gen || busyWs === w.id} onClick={() => void generate(w)} title={openId ? '生成/重新生成（落链承载 = 当前会话）' : '需要打开会话'}>
                        {m ? '↻ 重新生成' : '⬡ 生成'}
                      </button>
                      {gen && (
                        <button className="mini danger" onClick={() => void stop(w.id)}>
                          ■ 停止
                        </button>
                      )}
                    </span>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}

      {/* 与 ZCode 事件对照 · CAR 三原则（原型对照表） */}
      <table className="mtable">
        <thead>
          <tr>
            <th>维度</th>
            <th>CAR 口径</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>触发</td>
            <td>显式触发 · 随时可停（取消旗标步间检查）</td>
          </tr>
          <tr>
            <td>数据流</td>
            <td>全程本地零上传——落盘 userData/repo-wiki/（agent 不可写面）</td>
          </tr>
          <tr>
            <td>范围</td>
            <td>.git / node_modules / 拒绝规则路径出厂排除 · 文件数与字符双预算（禁全仓无界读）</td>
          </tr>
          <tr>
            <td>可审计</td>
            <td>repo-wiki/scan|outline|page|done 落会话链 · usage 计量 · 语料过 redact 脱敏</td>
          </tr>
          <tr>
            <td>版本</td>
            <td>每次覆盖先上链留底（repo-wiki/revise 对象叙事——模型不可见）再原子替换 · 链上版本历史可查看 / 回滚（仅当前会话链，append-only）</td>
          </tr>
        </tbody>
      </table>

      <p className="dim rw-foot">
        AI 取用：RepoWiki 面向人（与 CLAUDE.md/AGENTS.md 面向模型互补）；可选知识回流 = 显式开关缺省关（00
        总览页固定摘要注入）+ @页面显式引用——两者皆落链可查、零自动召回（RW-2 · D-46 修订版口径）· 更新策略 = 手动重新生成 ·
        页面正文经 DOMPurify 消毒渲染 · 语料与产出全程不出本机。
      </p>
    </section>
  )
}
