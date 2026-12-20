/**
 * 0.30.0 批 E（ZS-16）：变更 diff 视图（写前备份件 ↔ 链上 args.content 的行级 diff）+ 安全还原动作条。
 *
 *  - 取数 = file:diff（宿主读备份区——userData 拒绝预设内，fs_read 管线读不到；宿主按 fs_read 同口径脱敏 / 截断）；
 *    渲染层只做行级 diff（line-diff 纯函数：2000 行 / 200KB 上限 fail-visible）；
 *  - 还原 = file:restore（宿主重验当前 hash == 链上 after；不一致须 forced:true——本视图要求二次确认）；
 *    评估来自 file:diff.restore（只读判定），执行结果由宿主裁决——不信任渲染层缓存；
 *  - 显示面纪律：屏面文字的事实本体是落链事件；展开 / 确认是渲染层 UI 态（不落链不持久）。
 */
import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { formatBytes } from '../shared/file-preview'
import type { FileDiffResultDTO, FileRestoreResultDTO } from '../shared/ipc-contract'
import { CHANGE_KIND_LABEL, collapseDiff, lineDiff } from './line-diff'

export interface DiffPaneProps {
  workspaceId: string
  sessionId: string
  seq: number
  /** 还原成功后的通知（渲染层刷新派生面） */
  onRestored?: (r: FileRestoreResultDTO) => void
}

const BEFORE_STATE_NOTE: Record<FileDiffResultDTO['beforeState'], string> = {
  available: '',
  none: '该写入为新建——写前无原件（新建不可还原；下方为全部新增行）',
  missing: '写前备份件已被淘汰或移除——原件不可得，不可还原',
  directory: '该次删除为目录整树——不在文件还原范围',
  binary: '写前原件疑似二进制——文本面不可展示 / 不可还原',
  unreadable: '写前原件读取失败——不可还原',
}

export function DiffPane({ workspaceId, sessionId, seq, onRestored }: DiffPaneProps): ReactElement {
  const [data, setData] = useState<FileDiffResultDTO | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [restored, setRestored] = useState<FileRestoreResultDTO | null>(null)
  const [confirm, setConfirm] = useState<'none' | 'safe' | 'forced'>('none')
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set())
  const [rev, setRev] = useState(0)

  useEffect(() => {
    let alive = true
    setData(null)
    setError(null)
    setActionError(null)
    setConfirm('none')
    window.car
      .fileDiff(workspaceId, sessionId, seq)
      .then((r) => {
        if (alive) setData(r)
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      alive = false
    }
  }, [workspaceId, sessionId, seq, rev])

  const diff = useMemo(() => (data ? lineDiff(data.before ?? '', data.after ?? '') : null), [data])
  const items = useMemo(() => (diff?.ok ? collapseDiff(diff.rows, 3) : []), [diff])
  const hasChange = diff?.ok ? diff.added + diff.removed > 0 : false

  const doRestore = async (forced: boolean): Promise<void> => {
    setActionError(null)
    try {
      const r = await window.car.fileRestore(workspaceId, sessionId, seq, forced)
      setRestored(r)
      setConfirm('none')
      setRev((n) => n + 1)
      onRestored?.(r)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err))
      setConfirm('none')
    }
  }

  const state = data?.restore
  return (
    <div className="diff-view" data-testid="diff-view" data-seq={seq}>
      {error != null && <p className="fv-err">{error}</p>}
      {data == null && error == null && <p className="dim">读取变更中…（写前备份件 ↔ 链上 content · fs_read 同管线脱敏）</p>}
      {data && diff && (
        <>
          <div className="diff-head">
            <span className={`diff-kind k-${data.kind}`}>{CHANGE_KIND_LABEL[data.kind]}</span>
            <code className="file-path">{data.path}</code>
            <span className="dim">
              {data.kind === 'delete' ? `删除前 ${data.beforeBytes != null ? formatBytes(data.beforeBytes) : '大小未知'}` : `写后 ${data.afterBytes != null ? formatBytes(data.afterBytes) : '大小未知'}`} · 回合 {data.turnId} · 变更 seq {data.seq}
            </span>
            {data.redactedCount > 0 && <span className="fv-badge warn">已脱敏 {data.redactedCount} 处</span>}
            {data.truncated && <span className="fv-badge warn">原件超 256KB 已截断</span>}
            {!data.logged && <span className="fv-badge warn">回放会话 · 查看未落链</span>}
          </div>
          {BEFORE_STATE_NOTE[data.beforeState] && <p className="diff-note warn">{BEFORE_STATE_NOTE[data.beforeState]}</p>}
          {diff.ok ? (
            <>
              <div className="diff-stats" data-testid="diff-stats">
                <span className="diff-add">+{diff.added}</span>
                <span className="diff-del">−{diff.removed}</span>
                <span className="dim">共 {diff.aLines} 行 → {diff.bLines} 行{hasChange ? '' : ' · 两侧内容一致'}</span>
              </div>
              <div className="diff-body" data-testid="diff-body">
                {items.map((it, idx) =>
                  it.type === 'gap' ? (
                    <button key={`gap-${idx}`} className="diff-gap" data-testid="diff-gap" onClick={() => setExpanded((s) => new Set(s).add(idx))}>
                      ⋯ {it.count} 行未改（点击展开）
                    </button>
                  ) : (
                    <div key={`${it.type}-${it.a ?? 'x'}-${it.b ?? 'x'}-${idx}`} className={`diff-row ${it.type}`} data-testid={`diff-row-${it.type}`}>
                      <span className="diff-ln">{it.a ?? ''}</span>
                      <span className="diff-ln">{it.b ?? ''}</span>
                      <pre className="diff-text">{it.text === '' ? ' ' : it.text}</pre>
                    </div>
                  ),
                )}
              </div>
            </>
          ) : (
            <p className="diff-note warn" data-testid="diff-limited">
              变更超过 diff 上限（{diff.limitLines} 行 / {formatBytes(diff.limitBytes)}）：before {diff.aLines} 行 · {formatBytes(diff.aBytes)}，after {diff.bLines} 行 · {formatBytes(diff.bBytes)}——只给统计，不做逐行比对。
            </p>
          )}
          <div className="diff-restore-bar" data-testid="diff-restore-bar">
            {restored && (
              <p className="ok" data-testid="diff-restored">
                已还原到该次变更之前（file/restore 已落链{restored.backup ? ' · 还原前的当前内容已先备份到备份区' : ''}）
              </p>
            )}
            {state?.state === 'safe' && !restored && (
              <>
                <span className="dim">当前文件与该次变更之后的内容一致——可还原到变更之前（当前内容会先备份）。</span>
                {confirm === 'safe' ? (
                  <span className="diff-confirm" data-testid="diff-restore-confirm">
                    确认把文件写回变更之前的原件？
                    <button className="btn sm danger" data-testid="diff-restore-confirm-yes" onClick={() => void doRestore(false)}>
                      确认还原
                    </button>
                    <button className="btn sm" onClick={() => setConfirm('none')}>
                      取消
                    </button>
                  </span>
                ) : (
                  <button className="btn sm" data-testid="diff-restore" onClick={() => setConfirm('safe')}>
                    还原到此变更之前
                  </button>
                )}
              </>
            )}
            {state?.state === 'unsafe' && !restored && (
              <>
                <span className="warn" data-testid="diff-unsafe-reason">
                  不安全：{state.reason}
                </span>
                {confirm === 'forced' ? (
                  <span className="diff-confirm" data-testid="diff-restore-confirm">
                    强制还原会覆盖当前内容（当前内容会先备份到备份区；bash / 外部进程的改动不在还原范围）——确认强制还原？
                    <button className="btn sm danger" data-testid="diff-restore-confirm-yes" onClick={() => void doRestore(true)}>
                      确认强制还原
                    </button>
                    <button className="btn sm" onClick={() => setConfirm('none')}>
                      取消
                    </button>
                  </span>
                ) : (
                  <button className="btn sm danger" data-testid="diff-restore-forced" onClick={() => setConfirm('forced')}>
                    强制还原…
                  </button>
                )}
              </>
            )}
            {(state?.state === 'unavailable' || state?.state === 'readonly') && (
              <span className="dim" data-testid="diff-restore-unavailable">
                不可还原：{state.reason}
              </span>
            )}
            {actionError != null && <span className="fv-err" data-testid="diff-restore-error">{actionError}</span>}
          </div>
        </>
      )}
    </div>
  )
}
