/**
 * CW-1 · 工作区文件停靠页（清单 H2/H4/H5 = Q-CW1/3/4；《KnowWork工作台借鉴与CAR工作台设计》§4 CW-1）
 *
 * 右栏 dock「文件」tab：根目录懒加载树（点目录才请求下一层）+ 防抖搜索（缺省路径子串，「含内容」显式开关）
 * + 右键 5 动作（打开预览 / 在对话中引用 / 用系统默认应用打开 / 在资源管理器中显示 / 复制相对路径）+ 刷新。
 *
 * 边界：列举不入链（用户文件系统视图非模型读取）；一进内容仍走既有门（预览 file:preview / 系统打开 file/open）；
 * 不提供写动作（N-CW-3）；链接/junction/.car 不可见不可进（宿主守卫承担）；deny 规则文件仍列出但预览按既有门拒并给原因。
 * 刷新策略（P0 不做递归 fs.watch）：首次显示 / 窗口 focus / 文件类事件（refreshSignal）/ 手动——重取已展开层。
 */
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import type { FileSearchEntryDTO, FsListEntryDTO } from '../shared/ipc-contract.ts'

export interface WorkspaceFilePanelProps {
  workspaceId: string
  workspaceRoot: string
  /** 本会话改过的相对路径集（既有变更投影）——行上「改过」小点 */
  changedPaths: ReadonlySet<string>
  onPreview: (relPath: string) => void
  onReference: (relPath: string, kind: 'file' | 'dir') => void
  onOpenSystem: (absPath: string) => void
  onOpenChanges: () => void
  /** 刷新信号（文件类事件 / 窗口 focus 递增）——重取已展开层 */
  refreshSignal: number
  /** CW-4：定位目标相对路径（产出 / 变更行「定位」）——逐级展开到该文件 + 行闪烁 */
  locatePath?: string | null
  locateSignal?: number
}

interface MenuState {
  x: number
  y: number
  entry: FsListEntryDTO
}

const fmtSize = (n?: number): string => {
  if (n === undefined) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

export function WorkspaceFilePanel(props: WorkspaceFilePanelProps): ReactElement {
  const { workspaceId, workspaceRoot, changedPaths, onPreview, onReference, onOpenSystem, onOpenChanges, refreshSignal, locatePath, locateSignal } = props
  const [levels, setLevels] = useState<Map<string, FsListEntryDTO[]>>(new Map())
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [query, setQuery] = useState('')
  const [contentSearch, setContentSearch] = useState(false)
  const [results, setResults] = useState<FileSearchEntryDTO[] | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [flashPath, setFlashPath] = useState<string | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  const absOf = useCallback((rel: string): string => `${workspaceRoot}/${rel}`, [workspaceRoot])

  const loadLevel = useCallback(async (dirPath: string) => {
    try {
      const r = await window.car.workspaceFsList(workspaceId, dirPath)
      setLevels((prev) => new Map(prev).set(dirPath, r.entries))
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [workspaceId])

  // 首次显示 + 刷新信号：重取根与已展开层（保留展开态）
  useEffect(() => {
    void loadLevel('')
    for (const d of expanded) void loadLevel(d)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshSignal, loadLevel])

  // 窗口 focus 刷新已展开层
  useEffect(() => {
    const onFocus = (): void => {
      void loadLevel('')
      for (const d of expanded) void loadLevel(d)
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [expanded, loadLevel])

  // CW-4：定位——逐级展开祖先目录 + 行闪烁（locateSignal 递增触发；保留展开态）
  useEffect(() => {
    if (!locatePath || !locateSignal) return
    const parts = locatePath.split('/')
    const ancestors: string[] = []
    for (let i = 1; i < parts.length; i++) ancestors.push(parts.slice(0, i).join('/'))
    void loadLevel('')
    for (const d of ancestors) void loadLevel(d)
    setExpanded((prev) => {
      const next = new Set(prev)
      for (const d of ancestors) next.add(d)
      return next
    })
    setFlashPath(locatePath)
    const t = setTimeout(() => setFlashPath(null), 1600)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locateSignal])

  // 防抖搜索（250ms）；空 query = 回树视图
  useEffect(() => {
    const q = query.trim()
    if (q === '') {
      setResults(null)
      setTruncated(false)
      return
    }
    const t = setTimeout(() => {
      void (async () => {
        try {
          const r = await window.car.workspaceSearchFiles(workspaceId, q, { contentSearch })
          setResults(r.entries)
          setTruncated(r.truncated)
          setError(null)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        }
      })()
    }, 250)
    return () => clearTimeout(t)
  }, [query, contentSearch, workspaceId])

  // 右键菜单外点 / Esc 关闭
  useEffect(() => {
    if (!menu) return
    const onDown = (e: MouseEvent): void => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(null)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setMenu(null)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [menu])

  const toggleDir = (dirPath: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(dirPath)) next.delete(dirPath)
      else {
        next.add(dirPath)
        if (!levels.has(dirPath)) void loadLevel(dirPath)
      }
      return next
    })
  }

  const openMenu = (e: React.MouseEvent, entry: FsListEntryDTO): void => {
    e.preventDefault()
    setMenu({ x: e.clientX, y: e.clientY, entry })
  }

  const copyRel = async (rel: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(rel)
      setCopied(rel)
      setTimeout(() => setCopied(null), 1200)
    } catch {
      setError('复制失败（剪贴板不可用）')
    }
    setMenu(null)
  }

  const renderEntry = (entry: FsListEntryDTO, depth: number): ReactElement => {
    const isDir = entry.kind === 'dir'
    const isOpen = expanded.has(entry.path)
    const changed = changedPaths.has(entry.path)
    return (
      <div key={entry.path}>
        <div
          className={`wf-row${changed ? ' changed' : ''}${flashPath === entry.path ? ' flash' : ''}`}
          style={{ paddingLeft: 8 + depth * 14 }}
          data-testid="wf-row"
          data-path={entry.path}
          onClick={() => (isDir ? toggleDir(entry.path) : onPreview(entry.path))}
          onContextMenu={(e) => openMenu(e, entry)}
          title={entry.path}
        >
          <span className="wf-icon">{isDir ? (isOpen ? '▼' : '▶') : '📄'}</span>
          <span className="wf-name">{entry.name}</span>
          {!isDir && <span className="wf-size dim">{fmtSize(entry.size)}</span>}
          {changed && (
            <span className="wf-dot" data-testid="wf-changed-dot" title="本会话改过——点开变更" onClick={(e) => { e.stopPropagation(); onOpenChanges() }}>●</span>
          )}
        </div>
        {isDir && isOpen && (levels.get(entry.path) ?? []).map((c) => renderEntry(c, depth + 1))}
      </div>
    )
  }

  return (
    <div className="wf-panel" data-testid="workspace-file-panel">
      <div className="wf-search">
        <input
          className="wf-search-input"
          data-testid="wf-search-input"
          placeholder="搜索路径…（勾选「含内容」搜文件内容）"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <label className="wf-content-toggle" title="有限内容搜索：判定门拒的不读不报、单文件 ≤64KB、跳二进制、只出路径+行号">
          <input type="checkbox" data-testid="wf-content-toggle" checked={contentSearch} onChange={(e) => setContentSearch(e.target.checked)} />
          含内容
        </label>
        <button type="button" className="btn wf-refresh" data-testid="wf-refresh" title="刷新已展开层" onClick={() => { void loadLevel(''); for (const d of expanded) void loadLevel(d) }}>刷新</button>
      </div>
      {error && <div className="wf-error" data-testid="wf-error" role="alert">{error}</div>}
      {results !== null ? (
        <div className="wf-results" data-testid="wf-results">
          {truncated && <div className="wf-truncated dim" data-testid="wf-truncated">结果已截断（扫描/返回/预算封顶）</div>}
          {results.length === 0 && <div className="dim wf-empty">无命中</div>}
          {results.map((r) => (
            <div
              key={r.path}
              className="wf-row wf-result"
              data-testid="wf-result"
              data-path={r.path}
              onClick={() => onPreview(r.path)}
              onContextMenu={(e) => openMenu(e, { name: r.path.split('/').pop() ?? r.path, path: r.path, kind: r.kind })}
              title={r.path}
            >
              <span className="wf-icon">{r.kind === 'dir' ? '📁' : '📄'}</span>
              <span className="wf-name">{r.path}</span>
              {r.lines && r.lines.length > 0 && <span className="wf-lines dim">行 {r.lines.slice(0, 8).join(', ')}{r.lines.length > 8 ? '…' : ''}</span>}
            </div>
          ))}
        </div>
      ) : (
        <div className="wf-tree" data-testid="wf-tree">
          {(levels.get('') ?? []).map((e) => renderEntry(e, 0))}
          {levels.has('') && (levels.get('') ?? []).length === 0 && <div className="dim wf-empty">空目录</div>}
        </div>
      )}
      {menu && (
        <div className="wf-menu ctx-pop" data-testid="wf-menu" ref={menuRef} style={{ position: 'fixed', top: menu.y, left: menu.x, zIndex: 50 }}>
          <button type="button" className="btn" data-testid="wf-act-preview" onClick={() => { onPreview(menu.entry.path); setMenu(null) }}>打开预览</button>
          <button type="button" className="btn" data-testid="wf-act-reference" onClick={() => { onReference(menu.entry.path, menu.entry.kind); setMenu(null) }}>在对话中引用</button>
          {menu.entry.kind === 'file' && (
            <button type="button" className="btn" data-testid="wf-act-system" onClick={() => { onOpenSystem(absOf(menu.entry.path)); setMenu(null) }}>用系统默认应用打开</button>
          )}
          <button type="button" className="btn" data-testid="wf-act-reveal" onClick={() => { void window.car.fileReveal(absOf(menu.entry.path)); setMenu(null) }}>在资源管理器中显示</button>
          <button type="button" className="btn" data-testid="wf-act-copy" onClick={() => void copyRel(menu.entry.path)}>复制相对路径{copied === menu.entry.path ? ' ✓' : ''}</button>
        </div>
      )}
    </div>
  )
}
