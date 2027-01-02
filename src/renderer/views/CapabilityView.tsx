import { useCallback, useEffect, useRef, useState } from 'react'
import type { CapabilityEntryDTO, CapabilityHistoryDTO, CapabilityHistoryEntryDTO, CapabilityImportResultRow, CapabilityKindDTO, CapabilityStatusDTO, WorkspaceInfo } from '../../shared/ipc-contract'
import { CapabilityImportWizard } from '../wizard/CapabilityImportWizard'

/**
 * T-24 能力库视图（D2-S1 / PRD C-4 React 原生重写——D-C7 iframe 方案关闭）
 *
 * 口径：
 *  - 原型三栏同构：分类树（三分类 + 全部）/ 列表 / 详情；数据经 IPC 读 .car/capabilities/
 *    （白盒目录，同 .car/memory/ 纪律）；CRUD 落链承载 = 活跃会话（无活跃会话 = 操作禁用）；
 *  - 维护中/已退役条目可引用可编辑，状态徽标明示（禁静默）；
 *  - spec 超限 / id 非法 / 重复新建 = 宿主 fail-visible 红条。
 *  - FR-1b（2027-01-02）：详情面「版本与回滚（当前会话链）」+ 列表面「本会话链上已删除的条目」——
 *    数据源 capability:history（只读零落链）；回滚 = 单步回退到栈顶前一状态（显式二次确认 + toSeq 锚定防竞态），
 *    禁用原因直接显示宿主 blockedReason（UI 与宿主拒绝同源，不出现「能点但被拒」）。
 */

const KIND_LABEL: Record<CapabilityKindDTO, string> = { expert: '专家', skill: '技能', kb: '知识包' }
const STATUS_LABEL: Record<CapabilityStatusDTO, string> = { active: '启用', maintain: '维护中', retired: '已退役' }
const ID_RE = /^[a-z0-9-]+$/

const fmtTime = (ts: number): string => new Date(ts).toLocaleString()

/** FR-1b：版本行操作标签（rollback 是 pop，不产生新状态——另计次数） */
const OP_LABEL: Record<'write' | 'edit' | 'delete', string> = { write: '新建', edit: '编辑', delete: '删除' }

interface FormState {
  id: string
  kind: CapabilityKindDTO
  name: string
  version: string
  author: string
  tags: string
  spec: string
  status: CapabilityStatusDTO
}

const emptyForm: FormState = { id: '', kind: 'expert', name: '', version: '', author: '', tags: '', spec: '', status: 'active' }

export function CapabilityView({
  selected,
  openId,
  onFail,
  onStatus,
  onChanged,
}: {
  selected: WorkspaceInfo | null
  openId: string | null
  onFail: (e: unknown) => void
  onStatus: (s: string) => void
  /** 列表变化回调（App 侧引用菜单数据源刷新） */
  onChanged: () => void
}) {
  const [entries, setEntries] = useState<CapabilityEntryDTO[] | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [kindFilter, setKindFilter] = useState<CapabilityKindDTO | 'all'>('all')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [form, setForm] = useState<FormState | null>(null)
  const [editId, setEditId] = useState<string | null>(null)
  // SKILL.md 导入互认：逐文件结果（fail-visible——成功/失败分行呈现，禁静默吞）
  const [importResult, setImportResult] = useState<CapabilityImportResultRow[] | null>(null)
  // C4 导入向导：激活态（先预览后确认——直接导入按钮保留为专家路径）
  const [wizardOpen, setWizardOpen] = useState(false)
  // FR-1b：版本读模型（只读）+ 回滚进行态 + 读取失败显性化
  const [history, setHistory] = useState<CapabilityHistoryDTO | null>(null)
  const [histError, setHistError] = useState<string | null>(null)
  const [rolling, setRolling] = useState(false)

  const load = useCallback(async () => {
    if (!selected) return
    try {
      const r = await window.car.capabilityList(selected.id)
      setEntries(r.entries)
      setWarnings(r.warnings)
      onChanged()
    } catch (e) {
      onFail(e)
    }
  }, [selected, onFail, onChanged])
  // 副作用只随工作区切换重置表单/重载——onChanged/onFail 闭包身份不参与依赖（防父渲染重载循环吞表单状态）
  const loadRef = useRef(load)
  loadRef.current = load

  useEffect(() => {
    setEntries(null)
    setWarnings([])
    setSelectedId(null)
    setForm(null)
    setEditId(null)
    setImportResult(null)
    setWizardOpen(false)
    setHistory(null)
    setHistError(null)
    if (selected) void loadRef.current()
  }, [selected])

  // FR-1b：版本读模型随「工作区 / 当前会话 / 条目列表」加载（CRUD 与回滚都会换 entries → 自动刷新）
  useEffect(() => {
    if (!selected || !openId) {
      setHistory(null)
      setHistError(null)
      return
    }
    let cancelled = false
    void window.car
      .capabilityHistory(selected.id, openId)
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
  }, [selected, openId, entries])

  const histOf = (id: string): CapabilityHistoryEntryDTO | null => history?.entries.find((e) => e.id === id) ?? null
  /** 本会话链上已删除且盘面也不存在的条目（undelete 入口——capability:list 读盘面看不到它们） */
  const deletedEntries = (history?.entries ?? []).filter((e) => !e.topPresent && !e.diskPresent)
  const hist = selectedId ? histOf(selectedId) : null
  // 回滚可用判据与宿主同源（history.writable + canRollback）——禁用原因直接显示 blockedReason
  const canRoll = !!openId && !!history && history.writable && !!hist && hist.canRollback && !rolling
  const rollTip = !openId
    ? '需要打开该工作区的会话——版本历史记录在会话链上'
    : !history
      ? '版本历史未加载'
      : !history.writable
        ? '只读回放会话不可回滚——打开该会话（链完整即恢复可续写）后操作'
        : !hist
          ? '本会话链上没有该条目的变更记录'
          : !hist.canRollback
            ? (hist.blockedReason ?? '不可回滚')
            : '回退到栈顶的前一状态（当前盘面正文先留底到会话链——可再撤销）'

  const detail = entries?.find((e) => e.id === selectedId) ?? null
  const filtered = (entries ?? []).filter((e) => kindFilter === 'all' || e.kind === kindFilter)

  const startCreate = (): void => setForm({ ...emptyForm })
  const startEdit = (e: CapabilityEntryDTO): void => {
    setEditId(e.id)
    setForm({ id: e.id, kind: e.kind, name: e.name, version: e.version ?? '', author: e.author ?? '', tags: (e.tags ?? []).join(','), spec: e.spec, status: e.status })
  }

  const submit = async (): Promise<void> => {
    if (!selected || !openId || !form) return
    try {
      if (editId) {
        await window.car.capabilityEdit(selected.id, openId, editId, {
          name: form.name,
          kind: form.kind,
          spec: form.spec,
          status: form.status,
          ...(form.version ? { version: form.version } : {}),
          ...(form.author ? { author: form.author } : {}),
          ...(form.tags.trim() ? { tags: form.tags.split(/[,，;；\s]+/).filter(Boolean) } : { tags: [] }),
        })
        onStatus(`条目已更新（capability/edit 落链）`)
      } else {
        if (!ID_RE.test(form.id)) throw new Error('条目 id 非法——仅允许小写字母、数字、连字符')
        await window.car.capabilityWrite(selected.id, openId, {
          id: form.id,
          kind: form.kind,
          name: form.name,
          spec: form.spec,
          status: form.status,
          ...(form.version ? { version: form.version } : {}),
          ...(form.author ? { author: form.author } : {}),
          ...(form.tags.trim() ? { tags: form.tags.split(/[,，;；\s]+/).filter(Boolean) } : {}),
        })
        onStatus(`条目已创建（capability/write 落链；白盒文件 .car/capabilities/${form.id}.json）`)
      }
      setForm(null)
      setEditId(null)
      await load()
    } catch (e) {
      onFail(e)
    }
  }

  const remove = async (id: string): Promise<void> => {
    if (!selected || !openId) return
    try {
      await window.car.capabilityDelete(selected.id, openId, id)
      onStatus(`条目已删除（capability/delete 落链）`)
      if (selectedId === id) setSelectedId(null)
      await load()
    } catch (e) {
      onFail(e)
    }
  }

  // FR-1b：回滚 = 单步回退到栈顶前一状态（显式二次确认；toSeq 锚定栈顶防竞态回滚错对象）
  const doRollback = async (id: string, topSeq: number, label: string): Promise<void> => {
    if (!selected || !openId) return
    const target = histOf(id)?.rows.at(-2) ?? null
    if (
      !window.confirm(
        `把能力条目「${label}」回退到上一版？\n\n· 回退目标：seq ${target?.seq ?? '?'}（${target ? OP_LABEL[target.op] : '?'}${target && !target.present ? ' · 删除态' : ''}）\n· 当前盘面正文先留底到会话链（capability/rollback 补偿叙事）——可再撤销\n· 只回退一步；连续回滚逐版本回走（范围 = 当前会话链）`,
      )
    ) {
      return
    }
    try {
      setRolling(true)
      const r = await window.car.capabilityRollback(selected.id, openId, id, topSeq)
      onStatus(
        r.entry
          ? `条目「${r.entry.name}」已回退到上一版（${r.entry.spec.length} 字符 · 回退变更 seq ${r.fromSeq} · capability/rollback 落链——append-only，可再撤销）`
          : `条目 ${r.id} 已回退到删除态（文件移除 · 回退变更 seq ${r.fromSeq} · capability/rollback 落链）`,
      )
      await load()
    } catch (e) {
      onFail(e)
    } finally {
      setRolling(false)
    }
  }

  // SKILL.md 导入互认：选择器（main 侧，M-8 返回交接令牌）→ 宿主逐文件解析/写盘/落链 → 逐文件结果呈现
  const importSkills = async (): Promise<void> => {
    if (!selected || !openId) return
    try {
      const picked = await window.car.capabilityImportPick()
      if (!picked) return
      const r = await window.car.capabilityImport(selected.id, openId, picked.token)
      setImportResult(r.results)
      await load()
    } catch (e) {
      onFail(e)
    }
  }

  if (!selected) return <div className="view-empty">先选择工作区</div>

  return (
    <div className="cap-view">
      <div className="cap-tree">
        <div className="cap-title">
          能力库
          <button className="mini" disabled={!openId} onClick={() => setWizardOpen(true)} title="导入向导（先只读预览后确认执行——协议六条；直接导入按钮保留为专家路径）">
            ⌁ 向导
          </button>
          <button className="mini" disabled={!openId} onClick={() => void importSkills()} title="从 SKILL.md 导入（frontmatter name/description/tags 自动映射，正文 = spec；id 冲突自动 -2/-3 后缀）">
            ⇪ 导入
          </button>
          <button className="mini" disabled={!openId} onClick={startCreate} title="新建条目（CRUD 落链需活跃会话）">
            ＋ 新建
          </button>
        </div>
        {(['all', 'expert', 'skill', 'kb'] as const).map((k) => (
          <button key={k} className={`item ${kindFilter === k ? 'sel' : ''}`} onClick={() => setKindFilter(k)}>
            <span className="ico">{k === 'all' ? '◈' : '◆'}</span>
            <span>
              <b>{k === 'all' ? '全部条目' : KIND_LABEL[k]}</b>
              <small>{k === 'all' ? (entries ?? []).length : (entries ?? []).filter((e) => e.kind === k).length} 条</small>
            </span>
          </button>
        ))}
        <div className="cap-note">引用 = prompt 注入（纯文本进上下文）——不注册工具、不装载代码（PRD 分界红线）</div>
      </div>
      <div className="cap-list">
        {warnings.map((w) => (
          <div key={w} className="error" role="alert">
            条目载入跳过：{w}
          </div>
        ))}
        {importResult && (
          <div className="cap-import-result">
            {importResult.map((r, i) => (
              <div key={`${r.file}-${i}`} className={r.ok ? 'dim' : 'error'} role={r.ok ? undefined : 'alert'}>
                {r.ok ? (
                  <>
                    ⇪ 已导入 <b>{r.name}</b>（{r.id} · {r.chars} 字符 ← {r.file}）
                  </>
                ) : (
                  <>导入失败：{r.error}</>
                )}
              </div>
            ))}
          </div>
        )}
        {filtered.length === 0 && <div className="empty">暂无条目</div>}
        {filtered.map((e) => (
          <button key={e.id} className={`item ${selectedId === e.id ? 'sel' : ''}`} onClick={() => setSelectedId(e.id)}>
            <span className="ico">◆</span>
            <span>
              <b>
                {e.name}
                {e.status !== 'active' && <small className={`cap-status cap-status-${e.status}`}> {STATUS_LABEL[e.status]}</small>}
              </b>
              <small>
                {KIND_LABEL[e.kind]} · {e.id} · {e.spec.length} 字符
              </small>
            </span>
          </button>
        ))}
        {/* FR-1b：本会话链上已删除的条目（盘面列表看不到）——恢复 = 回滚到删除前那一版（单步） */}
        {openId && deletedEntries.length > 0 && (
          <div className="cap-deleted" data-testid="cap-deleted">
            <div className="cap-deleted-title">本会话链上已删除的条目（{deletedEntries.length}）</div>
            {deletedEntries.map((e) => (
              <div key={e.id} className="cap-deleted-row" data-testid={`cap-deleted-${e.id}`}>
                <span>
                  <b>{e.name ?? e.id}</b>
                  <small className="dim2"> {e.id} · seq {e.topSeq ?? '?'} 删除</small>
                </span>
                <button
                  className="mini"
                  data-testid={`cap-restore-${e.id}`}
                  disabled={!history?.writable || !e.canRollback || rolling}
                  title={e.canRollback ? '恢复被删条目（回滚到删除前那一版——正文取自会话链快照）' : (e.blockedReason ?? '不可恢复')}
                  onClick={() => { if (e.topSeq !== null) void doRollback(e.id, e.topSeq, e.name ?? e.id) }}
                >
                  ↩ 恢复
                </button>
                {!e.canRollback && e.blockedReason && <small className="dim2" data-testid={`cap-restore-blocked-${e.id}`}>{e.blockedReason}</small>}
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="cap-detail">
        {wizardOpen && selected && openId && (
          <CapabilityImportWizard
            workspaceId={selected.id}
            sessionId={openId}
            onCancel={() => setWizardOpen(false)}
            onDone={(msg) => { setWizardOpen(false); onStatus(msg) }}
            onChanged={() => { void loadRef.current() }}
          />
        )}
        {!wizardOpen && form && (
          <div className="cap-form">
            <div className="cap-title">{editId ? `编辑：${editId}` : '新建条目'}</div>
            {!editId && (
              <input placeholder="id（小写字母数字连字符，即文件名）" value={form.id} onChange={(e) => setForm({ ...form, id: e.target.value })} />
            )}
            <input placeholder="名称" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <div className="cap-form-row">
              <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as CapabilityKindDTO })}>
                {(['expert', 'skill', 'kb'] as const).map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]}
                  </option>
                ))}
              </select>
              <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as CapabilityStatusDTO })}>
                {(['active', 'maintain', 'retired'] as const).map((s) => (
                  <option key={s} value={s}>
                    {STATUS_LABEL[s]}
                  </option>
                ))}
              </select>
            </div>
            <div className="cap-form-row">
              <input placeholder="版本（可选）" value={form.version} onChange={(e) => setForm({ ...form, version: e.target.value })} />
              <input placeholder="作者（可选）" value={form.author} onChange={(e) => setForm({ ...form, author: e.target.value })} />
            </div>
            <input placeholder="标签（逗号分隔，可选）" value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} />
            <textarea
              placeholder="规范正文（注入物；≤ 20,000 字符，超限 fail-visible）"
              rows={14}
              value={form.spec}
              onChange={(e) => setForm({ ...form, spec: e.target.value })}
            />
            <div className="cap-form-row">
              <span className="dim">{form.spec.length} / 20,000 字符</span>
              <button className="btn" onClick={() => { setForm(null); setEditId(null) }}>
                取消
              </button>
              <button className="btn primary" disabled={!openId || !form.name.trim() || !form.spec.trim()} onClick={() => void submit()}>
                保存（落链）
              </button>
            </div>
            {!openId && <div className="dim">无活跃会话——CRUD 落链需活跃会话（先打开一个会话）</div>}
          </div>
        )}
        {!wizardOpen && !form && detail && (
          <div className="cap-meta">
            <div className="cap-title-row">
              <b>{detail.name}</b>
              <span className={`cap-status cap-status-${detail.status}`}>{STATUS_LABEL[detail.status]}</span>
            </div>
            <div className="dim">
              {KIND_LABEL[detail.kind]} · {detail.id}
              {detail.version ? ` · v${detail.version}` : ''}
              {detail.author ? ` · ${detail.author}` : ''}
            </div>
            {detail.tags && detail.tags.length > 0 && <div className="cap-tags">{detail.tags.map((t) => <span key={t} className="cap-tag">{t}</span>)}</div>}
            <div className="dim">
              创建 {fmtTime(detail.createdAt)} · 更新 {fmtTime(detail.updatedAt)} · 规范 {detail.spec.length} 字符
            </div>
            <pre className="cap-spec">{detail.spec}</pre>
            <div className="cap-form-row">
              <button className="btn" disabled={!openId} onClick={() => startEdit(detail)}>
                编辑
              </button>
              <button className="btn danger" disabled={!openId} onClick={() => void remove(detail.id)}>
                删除
              </button>
            </div>
            {/* FR-1b：版本与回滚（当前会话链）——只读投影；回滚 = 单步回退 + capability/rollback 补偿叙事 */}
            <details className="cap-hist" data-testid="cap-history" open>
              <summary>
                版本与回滚（当前会话链）{hist ? ` · ${hist.depth} 版` : ''}
                {hist && hist.rollbacks > 0 ? ` · 已回滚 ${hist.rollbacks} 次` : ''}
                {hist && !hist.diskMatchesTop && <span className="cap-hist-warn"> 盘面已被外部修改</span>}
              </summary>
              {!openId && <p className="dim">需要打开该工作区的会话——版本记录在会话链上（capability/write · edit · delete 叙事）。</p>}
              {openId && histError && (
                <p className="error" role="alert" data-testid="cap-history-error">版本历史读取失败：{histError}</p>
              )}
              {openId && !histError && !hist && (
                <p className="dim" data-testid="cap-history-empty">本会话链上没有该条目的变更记录——版本只覆盖编辑它的会话链（切到对应会话可查看 / 回滚）。</p>
              )}
              {openId && history && !history.writable && (
                <p className="dim">只读回放会话：历史可看，回滚不可用——打开该会话（链完整即恢复可续写）后可操作。</p>
              )}
              {hist && hist.rows.length > 0 && (
                <div className="cap-hist-rows">
                  {[...hist.rows].reverse().map((r, i) => (
                    <div key={r.seq} className={`cap-hist-row${i === 0 ? ' top' : ''}`} data-testid={`cap-version-${r.seq}`}>
                      <span className="dim2">seq {r.seq}</span>
                      <b>{OP_LABEL[r.op]}</b>
                      <span>{r.present ? `${r.name ?? '（无正文）'} · ${r.chars ?? '?'} 字符` : '删除态（文件不存在）'}</span>
                      {!r.snapshot && <span className="cap-hist-warn">旧形态记录·无正文</span>}
                      <span className="dim2">{fmtTime(r.ts)}</span>
                      {i === 0 && <span className="cap-hist-cur">当前</span>}
                    </div>
                  ))}
                </div>
              )}
              {hist && !hist.canRollback && hist.blockedReason && (
                <p className="dim" data-testid="cap-rollback-blocked">不可回滚：{hist.blockedReason}</p>
              )}
              <div className="cap-form-row">
                <button
                  className="btn"
                  data-testid="cap-rollback"
                  disabled={!canRoll}
                  title={rollTip}
                  onClick={() => { if (hist && hist.topSeq !== null) void doRollback(detail.id, hist.topSeq, hist.name ?? detail.name) }}
                >
                  ↩ 回滚到上一版
                </button>
                <span className="dim">单步回退 · 当前正文先留底到链（可再撤销）</span>
              </div>
            </details>
          </div>
        )}
        {!wizardOpen && !form && !detail && <div className="empty">选择条目查看详情</div>}
      </div>
    </div>
  )
}
