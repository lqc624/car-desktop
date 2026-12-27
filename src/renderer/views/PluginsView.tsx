import { useCallback, useEffect, useState } from 'react'
import type { PluginStateDTO, ToolSourceHotStateDTO, WorkspaceInfo } from '../../shared/ipc-contract'

/**
 * S4-S1 插件装载面（只读呈现——立项书 F-D4）：登记管理（userData/plugin-paths.json）+
 * 装载状态（mountPlugin 真实结果组合呈现——topo 标注 SKIPPED，K-S4-1 候选登记）+
 * 工具清单（T-22 缺省 write——工具调用过 M3 授权门留痕）。
 * 0.36.1（清单 C14①）：签名门 warn 档的未签名横幅随装载状态透出（内核契约「告警放行并留痕」——
 * 此前只读 allowed / error，缺省 warn 下未签名插件静默装载）。
 */

/** 装载报告 verify 阶段标记（签名门先于一切 import——未签名 warn 放行 / 门拒 / 通过） */
function verifyMarkOf(s: PluginStateDTO): string {
  if (s.warning) return '⚠ 未签名（warn 放行）'
  if (s.status === 'failed' && /CAR-E-SIG|签名门/.test(s.error ?? '')) return '✕'
  return '✓'
}

export function PluginsView({ selected }: { selected: WorkspaceInfo | null }) {
  const [registrations, setRegistrations] = useState<Array<{ id: string; file: string; manifest: unknown; sha256?: string }>>([])
  const [states, setStates] = useState<PluginStateDTO[] | null>(null)
  const [file, setFile] = useState('')
  const [name, setName] = useState('')
  const [version, setVersion] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  // C1 工具源热更新（W-4 last-good——缺省关 D-V10-2）
  const [hot, setHot] = useState<ToolSourceHotStateDTO | null>(null)

  const load = useCallback(async () => {
    setError(null)
    try {
      const r = await window.car.pluginsList()
      setRegistrations(r.registrations)
      setStates(r.states)
      setHot(await window.car.toolSourceHotGet())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const toggleHot = async (): Promise<void> => {
    setError(null)
    try {
      const next = await window.car.toolSourceHotSet(!(hot?.enabled ?? false))
      setHot(next)
      await load()
      setStatus(next.enabled ? `工具源热更新已开启${next.degraded ? '（watcher 降级——主功能不受影响）' : next.hasSnapshot ? '（last-good 快照已就绪）' : ''}` : '工具源热更新已关闭（回退会话创建时急装载）')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const pick = async (): Promise<void> => {
    setError(null)
    setStatus(null)
    try {
      const picked = await window.car.pluginsPick()
      if (picked) setFile(picked)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const add = async () => {
    setError(null)
    setStatus(null)
    try {
      const r = await window.car.pluginsAdd(file.trim(), { name: name.trim(), version: version.trim() || '1.0.0' })
      setRegistrations(r.registrations)
      setStates(r.states)
      setFile('')
      setName('')
      setVersion('')
      setStatus('已登记——装载发生在下一次会话创建（工作区内生效，工具过 M3 授权门）')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const remove = async (id: string) => {
    setError(null)
    try {
      const r = await window.car.pluginsRemove(id)
      setRegistrations(r.registrations)
      setStates(r.states)
      setStatus('已移除登记（下次会话创建生效）')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <section className="card viewcard">
      <h2>插件</h2>
      <p className="dim">
        装载走内核 mountPlugin 全纪律（manifest 校验 / erasable-only 门 / ApiImpl 收集）· 工具调用一律过
        M3 授权门留痕（T-22：未声明 sideEffect 按最高约束）· 签名门先于一切 import（CAR_SIG_ENFORCE=1
        硬拒 / 缺省 warn——未签名横幅在下方装载状态透出，并落 doctor「插件签名」行）· topo 阶段报告随内核候选 K-S4-1。
      </p>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      {status && <div className="status">{status}</div>}

      <h3>工具源热更新（W-4 last-good 快照）</h3>
      <div className="row wrap" style={{ margin: '8px 0' }}>
        <button className={`btn ${hot?.enabled ? 'danger' : 'primary'}`} onClick={() => void toggleHot()}>
          {hot?.enabled ? '关闭热更新' : '开启热更新'}
        </button>
        <span className="dim">
          缺省关（设置显式开）· 开启后：插件文件/登记变更 → 200ms 去抖 → 完整快照重建一次性提交 →
          重建失败保 last-good（loadErrors 显式呈现）· watcher 故障只降热更新，主功能不受影响 ·
          能力库为读径即热（每请求重读盘）无需此面
        </span>
      </div>
      {hot && (
        <div className={`banner ${hot.enabled ? (hot.degraded ? 'err' : 'ok') : ''}`} style={{ margin: '6px 0' }}>
          <b>{hot.enabled ? '已开启' : '已关闭'}</b>
          {hot.enabled && (
            <>
              {' · '}
              {hot.degraded ? <span>⚠ watcher 降级（热更新已停，重开开关恢复）</span> : hot.hasSnapshot ? <span>last-good 快照就绪（{new Date(hot.lastCommitAt ?? 0).toLocaleTimeString()}）</span> : <span>快照待首次构建</span>}
              {hot.loadErrors.length > 0 && <div className="dim">loadErrors：{hot.loadErrors.join('；')}</div>}
              {hot.watching.length > 0 && <div className="dim">监听：{hot.watching.join('、')}</div>}
            </>
          )}
        </div>
      )}

      <h3>登记插件</h3>
      <div className="row wrap">
        {/* H-3：路径源 = main 侧 dialog（用户显式选取）；登记时宿主钉 sha256 指纹，装载时重算比对 */}
        <button className="btn" onClick={() => void pick()}>选择文件…</button>
        <input className="grow mono" placeholder="插件模块绝对路径（选择器填入——须位于工作区外，建议 userData/plugins）" value={file} onChange={(e) => setFile(e.target.value)} />
        <input placeholder="name" value={name} style={{ width: 140 }} onChange={(e) => setName(e.target.value)} />
        <input placeholder="version" value={version} style={{ width: 100 }} onChange={(e) => setVersion(e.target.value)} />
        <button className="btn primary" disabled={!file.trim() || !name.trim()} onClick={() => void add()}>
          ＋ 登记（钉指纹）
        </button>
      </div>

      <h3>装载状态</h3>
      {states === null && <p className="dim">尚未装载（创建会话时发生）。</p>}
      {states?.length === 0 && <p className="dim">无登记插件。</p>}
      {states?.map((s) => (
        <div key={s.id} className={`banner ${s.status === 'loaded' ? (s.warning ? 'warn' : 'ok') : 'err'}`} data-testid="plugin-state">
          <b>{s.name ?? s.id}</b>
          {s.version && <small> @{s.version}</small>} · <span className="tag">{s.status === 'loaded' ? '已装载' : '装载失败'}</span>
          {s.status === 'loaded' && <div className="dim">工具：{s.tools.length ? s.tools.map((t) => <code key={t}>{t}</code>) : '（无工具注册）'}</div>}
          {s.error && <div className="dim">{s.error}</div>}
          {/* C14①：未签名横幅——warn 档放行只有指纹钉兜底，来源与完整性未经签名验证 */}
          {s.warning && (
            <div role="alert" data-testid="plugin-unsigned-warning">
              ⚠ 未签名装载：{s.warning}
            </div>
          )}
          <div className="dim">阶段：discover ✓ · parse ✓ · validate {s.status === 'loaded' ? '✓' : '✕'} · register {s.status === 'loaded' ? '✓' : 'SKIPPED'} · verify {verifyMarkOf(s)} · topo SKIPPED（K-S4-1）</div>
        </div>
      ))}

      <h3>登记清单</h3>
      <table className="mtable">
        <thead>
          <tr>
            <th>id</th>
            <th>文件</th>
            <th>指纹（sha256 前 12 位）</th>
            <th>manifest</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {registrations.length === 0 && (
            <tr>
              <td colSpan={5} className="dim">
                无登记
              </td>
            </tr>
          )}
          {registrations.map((p) => (
            <tr key={p.id}>
              <td className="mono">{p.id}</td>
              <td className="mono dim2">{p.file}</td>
              <td className="mono dim2">{p.sha256?.slice(0, 12) ?? '（无）'}</td>
              <td className="mono">{JSON.stringify(p.manifest)}</td>
              <td>
                <button className="mini danger" onClick={() => void remove(p.id)}>
                  ✕
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="dim">工作区：{selected ? <code>{selected.path}</code> : '未选择（装载为应用级登记，工具随工作区会话生效）'}</p>
    </section>
  )
}
