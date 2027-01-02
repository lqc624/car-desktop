/**
 * 会话产出区（0.28，2026-12-20 用户令「会话生成的文件要显示出来，并且能点击在右边显示多块区域展示」）。
 *
 * 右侧栏两段：
 *  - 文件条：本会话 fs_write 落盘的全部文件（generated-files.ts 纯投影；正式产出在前、草稿在后）——点一枚打开 / 激活它的块；
 *  - 多块展示：每个打开的文件一块（头 + 预览体），可同时开多块、各自收起 / 关闭；点头部切为活动块。
 * 读取与打开动作复用文件查看器同一管线：file:preview（fs_read 同管线脱敏 · 256KB 截断 · 二进制拒读）、
 * file/open 落链；预览体直接用 FileViewer 的 PreviewBody（md 渲染 / CSV 表格 / HTML 沙盒 / 图片 / 等宽原文同一口径）。
 * Z-7 反向感知：只有活动块上报视图（与文件查看器同一个 viewOpen 态——多块并排时取活动块；关闭产出区 = 清态）。
 */
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { PreviewBody } from './FileViewer'
import { formatBytes, previewIconOf } from '../shared/file-preview'
import type { FilePreviewResultDTO, ViewerStateDTO } from '../shared/ipc-contract'
import type { GeneratedFile } from './generated-files'

/** 文件条的条目：投影事实 + 按工作区根解析后的绝对路径（块的身份与预览 / 打开的入参） */
export interface ProducedFileView extends GeneratedFile {
  abs: string
}

export interface ProducedPaneProps {
  workspaceId: string
  sessionId: string
  files: ProducedFileView[]
  /** 已打开的块（绝对路径，按打开先后） */
  blocks: string[]
  activePath: string | null
  onActivate: (absPath: string) => void
  onRemove: (absPath: string) => void
  onRemoveAll: () => void
  onClose: () => void
  /** CW-4：在文件面板中定位（开 files tab + 逐级展开到该文件） */
  onLocate?: (absPath: string) => void
}

const baseName = (p: string): string => p.split(/[\\/]/).pop() || p

function ProducedBlock(props: { workspaceId: string; sessionId: string; path: string; file: GeneratedFile | null; active: boolean; onActivate: () => void; onRemove: () => void }): ReactElement {
  const { workspaceId, sessionId, path, file, active, onActivate, onRemove } = props
  const [data, setData] = useState<FilePreviewResultDTO | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [open, setOpen] = useState(true)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const reportTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    let alive = true
    setData(null)
    setError(null)
    setActionError(null)
    window.car
      .filePreview(workspaceId, sessionId, path)
      .then((r) => {
        if (alive) setData(r)
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
    }
  }, [path, sessionId, workspaceId])

  // Z-7：活动块上报视图（开 = viewOpen:true；切走 / 关块 / 关产出区 = viewOpen:false 清态）
  const reportNow = useCallback(
    (viewOpen: boolean, extra?: { scrollPercent?: number; selectionText?: string }): void => {
      void window.car
        .fileviewerReport({
          viewOpen,
          ...(viewOpen ? { path } : {}),
          ...(extra?.scrollPercent !== undefined ? { scrollPercent: extra.scrollPercent } : {}),
          ...(extra?.selectionText ? { selectionText: extra.selectionText.slice(0, 2000), selectionChars: Math.min(extra.selectionText.length, 2000) } : {}),
          updatedAt: Date.now(),
        } satisfies ViewerStateDTO)
        .catch(() => { /* 上报失败静默——反向感知是增强面非功能面 */ })
    },
    [path],
  )
  useEffect(() => {
    if (!active) return
    reportNow(true)
    const body = bodyRef.current
    const schedule = (extra: { scrollPercent?: number; selectionText?: string }): void => {
      if (reportTimer.current) clearTimeout(reportTimer.current)
      reportTimer.current = setTimeout(() => reportNow(true, extra), 300)
    }
    const onScroll = (): void => {
      if (!body) return
      const span = body.scrollHeight - body.clientHeight
      schedule({ scrollPercent: span > 0 ? Math.round((body.scrollTop / span) * 100) : 0 })
    }
    const onSelect = (): void => {
      const sel = window.getSelection()?.toString() ?? ''
      schedule({ selectionText: sel.length ? sel.slice(0, 2000) : undefined })
    }
    body?.addEventListener('scroll', onScroll, { passive: true })
    document.addEventListener('selectionchange', onSelect)
    return () => {
      body?.removeEventListener('scroll', onScroll)
      document.removeEventListener('selectionchange', onSelect)
      if (reportTimer.current) clearTimeout(reportTimer.current)
      reportNow(false)
    }
  }, [active, reportNow])

  const shellOpen = async (): Promise<void> => {
    setActionError(null)
    const r = await window.car.fileShellOpen(path, 'system')
    if (!r.ok) {
      setActionError(r.error ?? '系统打开失败')
      return
    }
    try {
      await window.car.fileOpen(workspaceId, sessionId, path, 'system')
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
    }
  }

  const meta =
    data != null
      ? `${formatBytes(data.size)} · ${new Date(data.mtime).toLocaleString()}${file ? ` · 写出 ${file.writes} 次（${file.turnId}）` : ''}`
      : error != null
        ? ''
        : '读取中…'
  return (
    <div className={`pp-block${active ? ' active' : ''}`} data-testid="produced-block" data-file={baseName(path)}>
      <div className="pp-bhead" onClick={onActivate} title={path}>
        <span className="pp-bico">{previewIconOf(path)}</span>
        <span className="pp-bname">{baseName(path)}</span>
        <span className="pp-bmeta">{meta}</span>
        {data && !data.logged && <span className="fv-badge warn">回放会话 · 动作未落链</span>}
        <button className="link-btn" title="用系统默认程序打开（file/open 落链）" onClick={(e) => { e.stopPropagation(); void shellOpen() }}>
          系统打开
        </button>
        <button className="link-btn" title={open ? '收起这一块的内容' : '展开这一块的内容'} onClick={(e) => { e.stopPropagation(); onActivate(); setOpen(!open) }}>
          {open ? '收起' : '展开'}
        </button>
        <button className="pp-bclose" title="关闭这一块" onClick={(e) => { e.stopPropagation(); onRemove() }}>
          ✕
        </button>
      </div>
      {open && (
        <div className="pp-bbody" ref={bodyRef}>
          {error != null ? (
            <p className="fv-err">{error}</p>
          ) : data == null ? (
            <p className="dim">读取中…（fs_read 同管线：redact 脱敏 · 256KB 截断 · 二进制拒读）</p>
          ) : (
            <PreviewBody data={data} path={path} />
          )}
        </div>
      )}
      {actionError != null && <span className="fv-err pp-act-err">{actionError}</span>}
    </div>
  )
}

export function ProducedPane({ workspaceId, sessionId, files, blocks, activePath, onActivate, onRemove, onRemoveAll, onClose, onLocate }: ProducedPaneProps): ReactElement {
  const fileOf = new Map(files.map((f) => [f.abs, f] as const))
  return (
    <aside className="produced-pane" data-testid="produced-pane">
      <div className="pp-head">
        <b>会话产出</b>
        <span className="dim">{files.length} 个文件 · fs_write 落盘</span>
        <span className="pp-flex" />
        {blocks.length > 0 && (
          <button className="link-btn" title="关闭全部文件块（文件条保留）" onClick={onRemoveAll}>
            清空
          </button>
        )}
        <button className="fv-close" title="收起产出区" onClick={onClose}>
          ✕
        </button>
      </div>
      <div className="pp-files" data-testid="produced-files">
        {files.map((f) => (
          <span key={f.abs} className="pp-chip-wrap">
            <button
              className={`pp-chip${activePath === f.abs ? ' active' : ''}${f.draft ? ' draft' : ''}`}
              data-testid="produced-chip"
              data-file={baseName(f.abs)}
              title={`${f.path} · ${f.bytes != null ? formatBytes(f.bytes) : '大小未知'} · 写出 ${f.writes} 次${f.draft ? ' · 草稿类' : ''}`}
              onClick={() => onActivate(f.abs)}
            >
              <span>{previewIconOf(f.abs)}</span>
              <span className="pp-name">{baseName(f.abs)}</span>
              {f.draft && <small className="dim">草稿</small>}
            </button>
            {onLocate && (
              <button className="link-btn pp-locate" data-testid="produced-locate" title="在文件面板中定位" onClick={() => onLocate(f.abs)}>定位</button>
            )}
          </span>
        ))}
      </div>
      <div className="pp-blocks" data-testid="produced-blocks">
        {blocks.length === 0 && (
          <div className="pp-empty">
            点上方文件，或消息里 fs_write 卡片的路径——文件内容在这里逐块展示，可同时打开多个。
            <br />
            预览与打开动作落审计链（file/preview · file/open）· 读取经 fs_read 同管线脱敏
          </div>
        )}
        {blocks.map((p) => (
          <ProducedBlock
            key={p}
            workspaceId={workspaceId}
            sessionId={sessionId}
            path={p}
            file={fileOf.get(p) ?? null}
            active={activePath === p}
            onActivate={() => onActivate(p)}
            onRemove={() => onRemove(p)}
          />
        ))}
      </div>
    </aside>
  )
}
