import { useCallback, useEffect, useState } from 'react'
import type { AuditExportResult, AuditReport, HarnessSurfaceDTO, SessionInfo, WorkspaceInfo } from '../../shared/ipc-contract'
import { auditAuthzRowText, auditInjectionRowText } from '../../shared/auditRows'

/**
 * S3-S4 审计流水页（渲染薄皮）：数据源 = audit:report（内核载入面——链校验单一权威），
 * 断链定位 brokenAt 可视化 + 授权审计行高亮 + 取证包导出（断链即锁定）。
 * 错误呈现纪律：fail-visible 红条全文展示。
 * 0.37.0（清单 F2 c / F5a）：授权留痕行显示原因（决策 · 判定人 · 附注 · 原因——此前只出载荷前 96 字符，
 * 看不出「凭什么拒」）；注入行显示注入类型与关键 meta（此前只出注入正文的前 96 字符）。文案取纯函数 auditRows。
 */

const ts = (n: number): string => new Date(n).toLocaleTimeString('sv-SE')
const preview = (v: unknown): string => JSON.stringify(v ?? null).slice(0, 96)
const metaOf = (e: { meta?: Record<string, unknown> | null }): Record<string, unknown> | null | undefined => e.meta

export function AuditView({ selected, sessions, focusSid, onFocused }: { selected: WorkspaceInfo | null; sessions: SessionInfo[]; focusSid?: string | null; onFocused?: () => void }) {
  const [sid, setSid] = useState<string | null>(null)
  const [report, setReport] = useState<AuditReport | null>(null)
  const [exported, setExported] = useState<AuditExportResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    setSid(null)
    setReport(null)
    setExported(null)
    setError(null)
  }, [selected?.id])

  // v0.4（T-29）：子链审计跳转——chat 叙事行「查看子链」携带 subagentId 预选并自动拉取
  // （子链文件 = {sessionsDir}/{subagentId}.jsonl，与普通链同通道载入）
  useEffect(() => {
    if (!focusSid) return
    setSid(focusSid)
    onFocused?.()
  }, [focusSid, onFocused])

  const load = useCallback(async () => {
    if (!selected || !sid) return
    setError(null)
    setStatus(null)
    setLoading(true)
    try {
      setReport(await window.car.auditReport(selected.id, sid))
      setExported(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [selected, sid])

  // v0.4（T-29）：sid 就位即自动拉取（跳转链路免二次点击；按钮保留为手动刷新）
  useEffect(() => {
    if (sid) void load()
  }, [load])

  const doExport = useCallback(async () => {
    if (!selected || !sid) return
    setError(null)
    setStatus(null)
    try {
      const r = await window.car.auditExport(selected.id, sid)
      setExported(r)
      setStatus(`取证包已导出并读回重验 PASS · ${r.files.length} 文件`)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [selected, sid])

  const intact = report?.chain.intact ?? false

  // 0.38.0（清单 C 组 · Harness² H2-2）：harness 现态只读投影（内核 dumpHarnessSurface 单一权威；只读、指纹、redact）
  const [harness, setHarness] = useState<HarnessSurfaceDTO | null>(null)
  const loadHarness = useCallback(async () => {
    if (!selected || !sid) return
    setError(null)
    try {
      setHarness(await window.car.governanceHarness(selected.id, sid))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [selected, sid])

  return (
    <section className="card viewcard">
      <h2>审计流水</h2>
      <p className="dim">会话 JSONL 哈希链校验（内核载入面单点权威）· 断链定位到 brokenAt · 取证包导出（断链即锁定）</p>

      {!selected && <p className="dim">先在侧栏选择工作区。</p>}
      {selected && (
        <>
          <div className="row">
            <select value={sid ?? ''} onChange={(e) => setSid(e.target.value || null)}>
              <option value="">选择会话…</option>
              {sessions.map((s) => (
                <option key={s.sessionId} value={s.sessionId}>
                  {s.parentSessionId ? '〔子 Agent〕' : ''}{s.title}（{s.sessionId}）
                </option>
              ))}
            </select>
            <button className="btn" disabled={!sid || loading} onClick={() => void load()}>
              {loading ? '载入中…' : '载入审计报告'}
            </button>
            <button className="btn primary" disabled={!report || !intact} onClick={() => void doExport()} title={intact ? '断链即中止' : '链校验未通过——导出锁定'}>
              ⬇ 导出取证包
            </button>
          </div>
          {error && (
            <div className="error" role="alert">
              {error}
            </div>
          )}
          {status && <div className="status">{status}</div>}

          {report && (
            <>
              <div className={`banner ${intact ? 'ok' : 'err'}`}>
                {intact ? (
                  <>✓ 哈希链校验通过 · {report.eventCount} 事件{report.tornTail ? ' · ⚠ 检出撕裂尾（崩溃半行已丢弃）' : ''}</>
                ) : (
                  <>✕ 哈希链断裂 @seq {report.chain.brokenAt} —— 导出与续写已锁定（先修审计面）</>
                )}
              </div>
              <table className="mtable">
                <thead>
                  <tr>
                    <th>seq</th>
                    <th>时间</th>
                    <th>kind</th>
                    <th>turn</th>
                    <th>载荷预览</th>
                  </tr>
                </thead>
                <tbody>
                  {report.events.map((e) => {
                    const isAuthz = e.turnId.startsWith('authz:')
                    // S6（D-S6-4）：记忆操作行高亮（memory/write·edit·delete·rollback——落链可查联动）
                    const isMemory = e.kind === 'memory'
                    const memType = isMemory ? String((e.payload as Record<string, unknown> | null)?.['type'] ?? '?') : null
                    const memId = isMemory ? String((e.payload as Record<string, unknown> | null)?.['id'] ?? '?') : null
                    // 0.37.0（清单 F5a）：注入行——meta.injection 在场即按类型 + 关键 meta 呈现（非注入行维持载荷预览）
                    const injectionText = e.kind === 'system' ? auditInjectionRowText(metaOf(e)) : null
                    // v0.9.0（D-SD5）：thinking 多块行徽标（内核 1.22 meta.blockIndex——多块链行级留痕；单块行原样）
                    const kindLabel =
                      e.kind === 'thinking' && typeof (e.meta as Record<string, unknown> | null | undefined)?.['blockIndex'] === 'number'
                        ? `thinking·块${(e.meta as Record<string, unknown>)['blockIndex']}`
                        : isMemory
                          ? `memory·${memType}`
                          : injectionText !== null
                            ? `system·注入`
                            : e.kind
                    return (
                      <tr key={e.seq} className={isAuthz ? 'hl-authz' : isMemory ? 'hl-memory' : ''}>
                        <td>{e.seq}</td>
                        <td className="mono">{ts(e.ts)}</td>
                        <td>{kindLabel}</td>
                        <td className="mono">{isAuthz ? 'authz:*' : e.turnId}</td>
                        <td className="mono dim2">
                          {/* 0.37.0（清单 F2 c）：授权行 = 决策 · 判定人 · 附注 · 原因（meta.reason） */}
                          {isAuthz
                            ? auditAuthzRowText((e.payload ?? {}) as Record<string, unknown>, metaOf(e))
                            : isMemory
                              ? `${memId} · ${preview(e.payload)}`
                              : injectionText !== null
                                ? injectionText
                                : preview(e.payload)}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </>
          )}

          {exported && (
            <div className="card inner">
              <b>取证包 · 读回重验 {exported.verify.ok ? 'PASS' : `FAIL（${exported.verify.brokenFile ?? '?'}）`}</b>
              <div className="dim">目录：<code>{exported.dir}</code></div>
              <div className="dim">
                文件：{exported.files.join(' · ')} · 事件数 {exported.eventCount} · 链校验 {exported.chainIntact ? 'PASS' : 'FAIL'}
              </div>
            </div>
          )}

          {/* 0.38.0（清单 C 组 · Harness² H2-2）：harness 现态只读投影面板 */}
          <div className="row">
            <button className="btn" disabled={!sid} onClick={() => void loadHarness()} data-testid="harness-load">
              载入 harness 现态投影
            </button>
          </div>
          {harness && (
            <div className="card inner" data-testid="harness-surface">
              <b>harness 现态（只读投影 · 指纹 = 规范化 JSON sha256）</b>
              {harness.prompt && (
                <div className="dim">提示来源：<code>{harness.prompt.source}</code> · 指纹 <code>{harness.prompt.fingerprint.slice(0, 12)}…</code></div>
              )}
              {harness.tools && (
                <div className="dim">工具面（{harness.tools.length}）：{harness.tools.map((t) => `${t.name}[${t.sideEffect}]`).join(' · ')}</div>
              )}
              {harness.authz && <div className="dim">授权能力：{harness.authz.capabilities.join(' / ')} · 指纹 <code>{harness.authz.fingerprint.slice(0, 12)}…</code></div>}
              {harness.memory && <div className="dim">记忆：条目 {harness.memory.entryCount} · 预算 {harness.memory.budgetChars} 字符 · 索引漂移 {harness.memory.indexDrift}</div>}
              {harness.subagents && <div className="dim">子代理类型：{harness.subagents.types.join(' / ')}</div>}
              {harness.policy && (
                <div className="dim">
                  策略指纹：压缩 <code>{harness.policy.compactionFingerprint?.slice(0, 12) ?? '—'}…</code> · 续轮 <code>{harness.policy.continuationFingerprint?.slice(0, 12) ?? '—'}…</code>
                </div>
              )}
              {harness.redactedCount !== undefined && <div className="dim">脱敏命中：{harness.redactedCount}</div>}
            </div>
          )}
        </>
      )}
    </section>
  )
}
