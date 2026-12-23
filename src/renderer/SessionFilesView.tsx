/**
 * 0.33.0 会话窗口 P0-2：会话「文件」View tab——本会话产出文件 + 文件变更清单（点击预览 / 查看 diff）。
 * 纯展示：零 IPC；打开动作由 App 注入（openFileViewer / openDiff → 右栏 dock tab）。
 */
import type { ReactElement } from 'react'
import { formatBytes, previewIconOf } from '../shared/file-preview'
import { changeStatsOf, changeStatsText, type FileChange } from './file-changes.ts'
import { CHANGE_KIND_LABEL } from './line-diff'

export interface SessionFilesViewProps {
  files: readonly { abs: string; path: string; bytes: number | null; writes: number; draft: boolean }[]
  changes: readonly FileChange[]
  onOpenFile: (file: { abs: string; path: string }) => void
  onOpenChange: (seq: number) => void
}

export function SessionFilesView({ files, changes, onOpenFile, onOpenChange }: SessionFilesViewProps): ReactElement {
  const stats = changeStatsOf(changes)
  return (
    <div className="session-altpane session-files-view" data-testid="session-files-view">
      <section className="sf-section">
        <div className="sf-head">
          <b>产出文件</b>
          <span className="dim">{files.length} 个 · fs_write 落盘</span>
        </div>
        {files.length === 0 ? (
          <div className="dim sf-empty">本会话还没有 fs_write 落盘的文件</div>
        ) : (
          <div className="sf-list">
            {files.map((f) => (
              <button key={f.abs} type="button" className="sf-row" data-testid="session-file-item" data-file={f.path} title={f.abs} onClick={() => onOpenFile(f)}>
                <span className="sf-ico">{previewIconOf(f.abs)}</span>
                <span className="sf-name">{f.path}</span>
                {f.draft && <small className="dim">草稿</small>}
                <span className="dim sf-meta">
                  {f.bytes != null ? formatBytes(f.bytes) : '大小未知'} · 写出 {f.writes} 次
                </span>
                <span className="link-btn">打开 ↗</span>
              </button>
            ))}
          </div>
        )}
      </section>
      <section className="sf-section">
        <div className="sf-head">
          <b>文件变更</b>
          <span className="dim">{changes.length > 0 ? changeStatsText(stats) + ' · 按链序' : '本会话还没有成功变更'}</span>
        </div>
        {changes.length === 0 ? (
          <div className="dim sf-empty">fs_write / fs_delete 成功后会在这里逐条列出（可查看 diff、安全还原）</div>
        ) : (
          <div className="sf-list">
            {changes.map((c) => (
              <div key={c.seq} className="sf-row sf-change" data-testid="session-file-change" data-seq={c.seq} data-kind={c.kind}>
                <span className={`diff-kind k-${c.kind}`}>{CHANGE_KIND_LABEL[c.kind]}</span>
                <code className="file-path" title={c.path}>{c.path}</code>
                <span className="dim sf-meta">
                  回合 {c.turnId} · {c.bytes != null ? formatBytes(c.bytes) : '大小未知'}
                </span>
                <button type="button" className="link-btn" data-testid="session-file-change-open" onClick={() => onOpenChange(c.seq)}>
                  查看变更
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}