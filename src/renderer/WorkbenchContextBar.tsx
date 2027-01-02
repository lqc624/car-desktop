/**
 * CW-2 · 执行上下文条（清单 H3 = Q-CW5 裁「合并只留一处」；《KnowWork工作台借鉴与CAR工作台设计》§4 CW-2）
 *
 * 会话头部第二行一条细 bar：⌂ 工作区 · ⑂ 本机执行 · 档位 [下拉] · 规则 文件 a/d/q · 命令 a/d/q · 模型 · ⓘ。
 * 纯展示 + 既有 IPC 接线（零新通道、零新事件）：档位下拉 = 既有 session:set-policy 三档原样（合并取代工具栏重复下拉）；
 * 规则计数读自 fileSecurity:get / commandSecurity:get（App 注入 summary）；ⓘ 固定文案 + 打开安全中心。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { SessionPolicyDTO } from '../shared/ipc-contract.ts'
import { CONTEXT_BAR_EXPLAIN, policyLabel, securityCountsText, type WorkbenchSecuritySummary } from '../shared/workbench-context.ts'

export interface WorkbenchContextBarProps {
  workspaceName: string
  workspacePath: string
  policy: SessionPolicyDTO
  onPolicyChange: (p: SessionPolicyDTO) => void
  showPolicy: boolean
  onTogglePolicy: () => void
  security: WorkbenchSecuritySummary
  modelLabel: string
  onOpenSecurity: () => void
}

const POLICY_MENU: ReadonlyArray<readonly [SessionPolicyDTO, string, string]> = [
  ['default', '默认安全', '规则外操作弹审批门 · 120s 超时默认拒绝'],
  ['session', '会话内放行', '工具调用自动批准（拒绝红线仍先决）· 逐次 policy 落链 · 已知局限：bash_run 无文件系统边界'],
  ['readonly', '只读模式', '写/删一律拒绝留痕 · 查询类照常（凭据目录询问档不削弱）'],
]

export function WorkbenchContextBar(props: WorkbenchContextBarProps): ReactElement {
  const { workspaceName, workspacePath, policy, onPolicyChange, showPolicy, onTogglePolicy, security, modelLabel, onOpenSecurity } = props
  const [infoOpen, setInfoOpen] = useState(false)
  const infoRef = useRef<HTMLSpanElement | null>(null)
  useEffect(() => {
    if (!infoOpen) return
    const onDown = (e: MouseEvent): void => {
      if (!infoRef.current?.contains(e.target as Node)) setInfoOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setInfoOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [infoOpen])
  return (
    <div className="wb-context-bar" data-testid="workbench-context-bar">
      <span className="wb-seg" data-testid="wb-ws" title={workspacePath}>⌂ {workspaceName}</span>
      <span className="wb-sep" aria-hidden>·</span>
      <span className="wb-seg" title="本会话在本地 utilityProcess 宿主内执行（无云端沙箱）">⑂ 本机执行</span>
      <span className="wb-sep" aria-hidden>·</span>
      <span className="wb-seg wb-policy-wrap">
        <button
          type="button"
          className="wb-policy-btn"
          data-testid="wb-policy-btn"
          aria-haspopup="menu"
          aria-expanded={showPolicy}
          title="会话授权策略（切换落链 session/policy）"
          onClick={onTogglePolicy}
        >
          档位 [{policyLabel(policy)} ▾]
        </button>
        {showPolicy && (
          <div className="ctx-pop policy-menu" data-testid="wb-policy-menu" role="menu">
            {POLICY_MENU.map(([p, label, desc]) => (
              <button key={p} type="button" className={`btn ${policy === p ? 'primary' : ''}`} onClick={() => onPolicyChange(p)}>
                {label}
                <small className="dim" style={{ display: 'block', fontWeight: 400 }}>{desc}</small>
              </button>
            ))}
          </div>
        )}
      </span>
      <span className="wb-sep" aria-hidden>·</span>
      <span className="wb-seg" data-testid="wb-security" title="文件 / 命令安全规则三档计数（allow/deny/ask）；读自安全中心，保存后刷新">
        {securityCountsText(security)}
      </span>
      <span className="wb-sep" aria-hidden>·</span>
      <span className="wb-seg" data-testid="wb-model" title="会话模型">模型 {modelLabel}</span>
      <span className="wb-info-wrap" ref={infoRef}>
        <button type="button" className="wb-info" data-testid="wb-info" aria-expanded={infoOpen} title="执行上下文说明" onClick={() => setInfoOpen((v) => !v)}>ⓘ</button>
        {infoOpen && (
          <div className="wb-info-pop" data-testid="wb-info-pop" role="dialog">
            <p className="dim" style={{ margin: '0 0 6px' }}>{CONTEXT_BAR_EXPLAIN}</p>
            <button type="button" className="btn" data-testid="wb-open-security" onClick={() => { setInfoOpen(false); onOpenSecurity() }}>打开安全中心</button>
          </div>
        )}
      </span>
    </div>
  )
}
