/**
 * OR-B3（清单 H16 · Q-OR-7 裁「立项最小」）：git 证据面——会话变更面板（0.30.0 批 E）里的显式动作区。
 *
 * 链上 fs_write / fs_delete 只盖工具写入，bash / 浏览器 / 进程外的改动不在链上（面板头注的盲区）；本区读时拉
 * `workspace:git-evidence`（宿主只读 `git status` / `git diff HEAD`，基线 HEAD，出站已脱敏、封顶显式标注）把它们摆出来。
 * 只陈述不判责、不落链、本区无任何写动作（无 add / checkout / restore）；非 git 工作区 / git 失败如实明示。
 * 显式按钮触发（不在面板打开时自动跑子进程）。
 */
import { useMemo, useState, type ReactElement } from 'react'
import type { GitEvidenceDTO, GitEvidenceFileDTO } from '../shared/ipc-contract'
import { GIT_EVIDENCE_KIND_LABEL, splitUnifiedDiff } from '../shared/git-evidence'

type Ui =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'done'; result: GitEvidenceDTO }

export function GitEvidenceSection({ workspaceId }: { workspaceId: string }): ReactElement {
  const [ui, setUi] = useState<Ui>({ state: 'idle' })
  const [active, setActive] = useState<string | null>(null)
  const load = (): void => {
    setUi({ state: 'loading' })
    setActive(null)
    window.car
      .workspaceGitEvidence(workspaceId)
      .then((result) => setUi({ state: 'done', result }), (e: unknown) =>
        setUi({ state: 'done', result: { state: 'unavailable', reason: e instanceof Error ? e.message : String(e) } }),
      )
  }
  const ok = ui.state === 'done' && ui.result.state === 'ok' ? ui.result : null
  const sections = useMemo(() => (ok ? splitUnifiedDiff(ok.diff) : []), [ok])
  const shown = active != null ? sections.find((s) => s.path === active)?.text ?? null : null
  return (
    <div className="git-ev" data-testid="git-evidence" data-state={ui.state === 'done' ? ui.result.state : ui.state}>
      <div className="git-ev-head">
        <span className="tc-badge">git 证据面</span>
        <span>基线 HEAD · 含 bash / 外部进程的改动 · 只读</span>
        <button className="link-btn" data-testid="git-evidence-load" disabled={ui.state === 'loading'} onClick={load}>
          {ui.state === 'loading' ? '读取中…' : ui.state === 'idle' ? '读取 git 面' : '刷新 git 面'}
        </button>
      </div>
      {ui.state === 'done' && ui.result.state === 'not-git' && (
        <div className="git-ev-state" data-testid="git-evidence-state" data-state="not-git">
          非 git 工作区——git 证据面不适用（未调用 git）
        </div>
      )}
      {ui.state === 'done' && ui.result.state === 'unavailable' && (
        <div className="git-ev-state" data-testid="git-evidence-state" data-state="unavailable">
          git 证据面不可用：{ui.result.reason}
        </div>
      )}
      {ok && (
        <>
          <div className="git-ev-state" data-testid="git-evidence-state" data-state="ok">
            {ok.unborn ? 'HEAD 未生（仓库无提交，无基线可比——不出 diff）' : `HEAD ${ok.head}`}
            {' · '}
            {ok.files.length === 0 ? '工作区无未提交改动' : `${ok.files.filter((f) => f.kind !== 'untracked').length} 已跟踪改动 · ${ok.files.filter((f) => f.kind === 'untracked').length} 未跟踪`}
            {ok.filesTruncated && <span className="git-ev-warn"> · 清单已截断（仅列前 {ok.files.length} 条）</span>}
            {ok.redactedCount > 0 && <span className="git-ev-warn"> · 已脱敏 {ok.redactedCount} 处</span>}
            {ok.diffTruncated && <span className="git-ev-warn"> · diff 已截断</span>}
            {' · 未跟踪文件只列清单不出内容'}
          </div>
          {ok.files.length > 0 && (
            <div className="git-ev-files" data-testid="git-evidence-files">
              {ok.files.map((f: GitEvidenceFileDTO) => (
                <button
                  key={`${f.xy} ${f.path}`}
                  className="git-ev-file"
                  data-testid="git-evidence-file"
                  data-kind={f.kind}
                  data-path={f.path}
                  data-active={active === f.path}
                  title={f.orig != null ? `${f.orig} → ${f.path}` : f.path}
                  onClick={() => setActive(active === f.path ? null : f.path)}
                >
                  <span className={`git-ev-kind k-${f.kind}`}>{GIT_EVIDENCE_KIND_LABEL[f.kind]}</span>
                  <code className="file-path">{f.orig != null ? `${f.orig} → ${f.path}` : f.path}</code>
                  {f.staged && <span className="dim">已暂存</span>}
                </button>
              ))}
            </div>
          )}
          {!ok.unborn && (
            <pre className="git-ev-diff" data-testid="git-evidence-diff" data-file={active ?? ''}>
              {active == null
                ? ok.diff || '无已跟踪文件改动（未跟踪文件不出内容）'
                : (shown ?? '该文件无 diff 段（未跟踪文件只列清单不出内容）')}
            </pre>
          )}
        </>
      )}
    </div>
  )
}
