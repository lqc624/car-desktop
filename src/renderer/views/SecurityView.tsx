import { useCallback, useEffect, useState } from 'react'
import type { BrowserSettingsDTO, CommandRuleDTO, FileRuleDTO, NetworkRuleDTO, SecuritySettings } from '../../shared/ipc-contract'

/**
 * S3-S3 安全中心设置页（对照原型 v0.3；S3-S2/S3-S3 通道消费）：
 * 规则表（首条命中语义——数组序 = 优先级）+ 备份开关/上限 + 新建会话默认策略。
 * 规则编辑 = 工作副本 + 显式「保存变更」（fileSecurity:set 全量替换，宿主校验 fail-visible）。
 */

const TIERS = ['allow', 'ask', 'deny'] as const
type Tier = (typeof TIERS)[number]
const TIER_LABEL: Record<Tier, string> = { allow: '允许', ask: '询问', deny: '拒绝' }
const POLICY_LABEL = { default: '默认安全', session: '会话内放行', readonly: '只读模式' } as const

export function SecurityView() {
  const [rules, setRules] = useState<FileRuleDTO[]>([])
  const [dirty, setDirty] = useState(false)
  const [settings, setSettings] = useState<SecuritySettings | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [newPath, setNewPath] = useState('')
  const [quotaInput, setQuotaInput] = useState('2000')
  const [netRules, setNetRules] = useState<NetworkRuleDTO[]>([])
  const [netPattern, setNetPattern] = useState('')
  const [netTier, setNetTier] = useState<'allow' | 'ask' | 'deny'>('ask')
  // WB-5（v0.19 C2）：命令安全规则（bash_run 命令内容面——deny 硬拒 / ask 确认卡 / allow 直判）
  const [cmdRules, setCmdRules] = useState<CommandRuleDTO[]>([])
  const [cmdDirty, setCmdDirty] = useState(false)
  const [cmdPattern, setCmdPattern] = useState('')
  const [cmdKind, setCmdKind] = useState<'prefix' | 'regex'>('prefix')
  const [cmdTier, setCmdTier] = useState<'allow' | 'ask' | 'deny'>('ask')
  // C3-B1：受控浏览器（缺省关 D-V10-2——开关 + 清除面）
  const [browserState, setBrowserState] = useState<BrowserSettingsDTO | null>(null)
  const [browserError, setBrowserError] = useState<string | null>(null)

  const loadBrowser = useCallback(async () => {
    setBrowserError(null)
    try {
      setBrowserState(await window.car.browserGet())
    } catch (e) {
      setBrowserError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    void loadBrowser()
  }, [loadBrowser])

  const toggleBrowser = async (): Promise<void> => {
    setBrowserError(null)
    try {
      setBrowserState(await window.car.browserSet(!(browserState?.enabled ?? false)))
    } catch (e) {
      setBrowserError(e instanceof Error ? e.message : String(e))
    }
  }

  const clearBrowser = async (cookies: boolean, cache: boolean): Promise<void> => {
    setBrowserError(null)
    try {
      const r = await window.car.browserClearData(cookies, cache)
      setStatus(`受控浏览器已清除：${r.cleared.join('、') || '无'}`)
    } catch (e) {
      setBrowserError(e instanceof Error ? e.message : String(e))
    }
  }

  // B-2 §4.7 revoke：浏览器网络授权记录清除（宿主 revoke——派发前现读盘即失效）
  const revokeGrants = async (): Promise<void> => {
    setBrowserError(null)
    try {
      await window.car.browserRevokeGrants()
      setStatus('浏览器网络授权记录已清除（下次 browser_open 一律重新人审）')
    } catch (e) {
      setBrowserError(e instanceof Error ? e.message : String(e))
    }
  }

  // B-3：截图证据清除（main 侧 userData 显式动作——证据是审计材料非缓存，禁静默驱逐）
  const clearEvidence = async (): Promise<void> => {
    setBrowserError(null)
    try {
      setBrowserState(await window.car.browserClearEvidence())
      setStatus('截图证据已清除（userData/browser-shots 整目录）')
    } catch (e) {
      setBrowserError(e instanceof Error ? e.message : String(e))
    }
  }

  const load = useCallback(async () => {
    setError(null)
    try {
      const st = await window.car.fileSecurityGet()
      setRules(st.rules)
      setNetRules(st.networkRules)
      setDirty(false)
      const cs = await window.car.commandSecurityGet()
      setCmdRules(cs.rules)
      setCmdDirty(false)
      setSettings(await window.car.securitySettingsGet())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (settings) setQuotaInput(String(Math.round(settings.autoBackup.maxTotalBytes / (1024 * 1024))))
  }, [settings])

  const saveRules = async () => {
    setError(null)
    setStatus(null)
    try {
      const st = await window.car.fileSecuritySet({ version: 2, rules, networkRules: netRules })
      setRules(st.rules)
      setNetRules(st.networkRules)
      setDirty(false)
      setStatus(`规则已保存（文件 ${st.rules.length} 条 · 网络 ${st.networkRules.length} 条·首条命中优先）`)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const resetRules = async () => {
    setError(null)
    setStatus(null)
    try {
      const st = await window.car.fileSecurityReset()
      setRules(st.rules)
      setNetRules(st.networkRules)
      setDirty(false)
      setStatus('已重置为出厂预设（8 条）')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const addRule = () => {
    const p = newPath.trim()
    if (!p) return
    setRules((prev) => [{ id: 'r-' + Date.now().toString(36), path: p, read: 'ask', write: 'ask', delete: 'ask' }, ...prev])
    setNewPath('')
    setDirty(true)
    setStatus('已添加到顶部（未命中规则时保持现有安全策略；记得保存）')
  }

  const setTier = (i: number, k: 'read' | 'write' | 'delete', v: Tier) => {
    setRules((prev) => prev.map((r, idx) => (idx === i ? { ...r, [k]: v } : r)))
    setDirty(true)
  }
  const move = (i: number, dir: -1 | 1) => {
    setRules((prev) => {
      const j = i + dir
      if (j < 0 || j >= prev.length) return prev
      const next = [...prev]
      ;[next[i], next[j]] = [next[j], next[i]]
      return next
    })
    setDirty(true)
  }
  const remove = (i: number) => {
    setRules((prev) => prev.filter((_, idx) => idx !== i))
    setDirty(true)
  }

  const saveSettings = async (patch: Parameters<typeof window.car.securitySettingsSet>[0]) => {
    setError(null)
    setStatus(null)
    try {
      setSettings(await window.car.securitySettingsSet(patch))
      setStatus('设置已保存')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  // —— WB-5（v0.19 C2）：命令安全规则（工作副本 + 显式保存，commandSecurity:set 全量替换） ——
  const saveCmdRules = async () => {
    setError(null)
    setStatus(null)
    try {
      const st = await window.car.commandSecuritySet({ version: 1, rules: cmdRules })
      setCmdRules(st.rules)
      setCmdDirty(false)
      setStatus(`命令规则已保存（${st.rules.length} 条·首条命中优先）`)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const resetCmdRules = async () => {
    setError(null)
    setStatus(null)
    try {
      const st = await window.car.commandSecurityReset()
      setCmdRules(st.rules)
      setCmdDirty(false)
      setStatus(`已重置为出厂预设（${st.rules.length} 条）`)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const addCmdRule = () => {
    const p = cmdPattern.trim()
    if (!p) return
    setCmdRules((prev) => [{ id: 'cmd-' + Date.now().toString(36), pattern: p, kind: cmdKind, tier: cmdTier }, ...prev])
    setCmdPattern('')
    setCmdDirty(true)
    setStatus('已添加到顶部（未命中命令保持现行授权编排；记得保存）')
  }

  const moveCmd = (i: number, dir: -1 | 1) => {
    setCmdRules((prev) => {
      const j = i + dir
      if (j < 0 || j >= prev.length) return prev
      const next = [...prev]
      ;[next[i], next[j]] = [next[j], next[i]]
      return next
    })
    setCmdDirty(true)
  }

  const removeCmd = (i: number) => {
    setCmdRules((prev) => prev.filter((_, idx) => idx !== i))
    setCmdDirty(true)
  }

  return (
    <section className="card viewcard">
      <h2>安全中心</h2>
      <p className="dim">
        按路径分别配置读取、写入和删除权限；未命中规则时保持现有安全策略。判定顺序 = 文件规则 → 会话 grant →
        M3 授权门；规则判决 100% 落审计链。
      </p>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      {status && <div className="status">{status}</div>}

      <h3>文件安全规则</h3>
      <div className="row">
        <input
          className="grow"
          placeholder="例如：%USERPROFILE%\.cache\myapp\（尾分隔符 = 目录规则；变量白名单 USERPROFILE/WORKSPACE/APPDATA）"
          value={newPath}
          onChange={(e) => setNewPath(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && newPath.trim()) addRule()
          }}
        />
        <button className="btn" disabled={!newPath.trim()} onClick={addRule}>
          ＋ 添加（默认询问×3）
        </button>
      </div>
      <p className="dim">规则按从上到下顺序匹配，命中第一条后停止；新规则默认添加到顶部。带尾分隔符 = 目录规则（含子树），不带 = 精确文件规则。</p>
      <div className="rules">
        {rules.map((r, i) => (
          <div key={r.id} className={`rule-row ${i === 0 ? 'first' : ''}`}>
            <span className="idx">{i === 0 ? '最先匹配' : `#${i + 1}`}</span>
            {r.preset && <span className="tag ok">预设</span>}
            <code className="path">{r.path}</code>
            {(['read', 'write', 'delete'] as const).map((k) => (
              <span key={k} className="tier">
                <label>{k === 'read' ? '读取' : k === 'write' ? '写入' : '删除'}</label>
                <select value={r[k]} onChange={(e) => setTier(i, k, e.target.value as Tier)}>
                  {TIERS.map((t) => (
                    <option key={t} value={t}>
                      {TIER_LABEL[t]}
                    </option>
                  ))}
                </select>
              </span>
            ))}
            <span className="ops">
              <button className="mini" title="上移（提高优先级）" disabled={i === 0} onClick={() => move(i, -1)}>
                ▲
              </button>
              <button className="mini" title="下移" disabled={i === rules.length - 1} onClick={() => move(i, 1)}>
                ▼
              </button>
              <button className="mini danger" title="删除规则" onClick={() => remove(i)}>
                ✕
              </button>
            </span>
          </div>
        ))}
      </div>
      <div className="row">
        <button className="btn primary" disabled={!dirty} onClick={() => void saveRules()}>
          {dirty ? '● 保存变更' : '保存变更'}
        </button>
        <button className="btn" onClick={() => void resetRules()}>
          ↺ 重置为默认
        </button>
      </div>

      <h3>网络规则（远程 MCP 工具 · net 类）</h3>
      <div className="row wrap">
        <input className="grow mono" placeholder="域名（example.com / *.example.com）或 URL 前缀（https://api.example.com/v1）" value={netPattern} onChange={(e) => setNetPattern(e.target.value)} />
        <select value={netTier} onChange={(e) => setNetTier(e.target.value as 'allow' | 'ask' | 'deny')}>
          <option value="allow">允许</option>
          <option value="ask">询问</option>
          <option value="deny">拒绝</option>
        </select>
        <button className="btn" disabled={!netPattern.trim()} onClick={() => { setNetRules((prev) => [...prev, { id: 'net-' + Date.now().toString(36), pattern: netPattern.trim(), tier: netTier }]); setNetPattern(''); setDirty(true) }}>
          ＋ 添加（默认{netTier === 'allow' ? '允许' : netTier === 'ask' ? '询问' : '拒绝'}）
        </button>
      </div>
      <p className="dim">首条命中；未命中 = ask（MCP 工具全过人审门）。domain 精确/子域、*.domain 仅子域、URL 前缀精确匹配。</p>
      <div className="rules">
        {netRules.length === 0 && <p className="dim">无网络规则。</p>}
        {netRules.map((r, i) => (
          <div key={r.id} className="rule-row">
            <span className="idx">{i === 0 ? '最先匹配' : '#' + (i + 1)}</span>
            <code className="path">{r.pattern}</code>
            <span className="tier">
              <select value={r.tier} onChange={(e) => { setNetRules((prev) => prev.map((x, xi) => (xi === i ? { ...x, tier: e.target.value as 'allow' | 'ask' | 'deny' } : x))); setDirty(true) }}>
                <option value="allow">允许</option>
                <option value="ask">询问</option>
                <option value="deny">拒绝</option>
              </select>
            </span>
            <span className="ops">
              <button className="mini" disabled={i === 0} onClick={() => { setNetRules((prev) => { const next = [...prev]; [next[i], next[i - 1]] = [next[i - 1], next[i]]; return next }); setDirty(true) }}>▲</button>
              <button className="mini" disabled={i === netRules.length - 1} onClick={() => { setNetRules((prev) => { const next = [...prev]; [next[i], next[i + 1]] = [next[i + 1], next[i]]; return next }); setDirty(true) }}>▼</button>
              <button className="mini danger" onClick={() => { setNetRules((prev) => prev.filter((_, xi) => xi !== i)); setDirty(true) }}>✕</button>
            </span>
          </div>
        ))}
      </div>
      <h3>命令安全规则（bash_run · WB-5）</h3>
      <div className="row wrap">
        <input
          className="grow mono"
          placeholder="prefix = 字面（如 rm -rf）；regex = 表达式（如 remove-item\s+[^&|;]*-recurse）"
          value={cmdPattern}
          onChange={(e) => setCmdPattern(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && cmdPattern.trim()) addCmdRule()
          }}
        />
        <select value={cmdKind} onChange={(e) => setCmdKind(e.target.value as 'prefix' | 'regex')}>
          <option value="prefix">前缀</option>
          <option value="regex">正则</option>
        </select>
        <select value={cmdTier} onChange={(e) => setCmdTier(e.target.value as 'allow' | 'ask' | 'deny')}>
          <option value="allow">允许</option>
          <option value="ask">询问</option>
          <option value="deny">拒绝</option>
        </select>
        <button className="btn" disabled={!cmdPattern.trim()} onClick={addCmdRule}>
          ＋ 添加（默认{cmdTier === 'allow' ? '允许' : cmdTier === 'ask' ? '询问' : '拒绝'}）
        </button>
      </div>
      <p className="dim">
        首条命中；未命中命令保持现行授权编排（M3 门零变化）。命令按 &amp;&amp; / || / ; / | 切段逐段对质（复合命令不构成绕过）；win32
        匹配不分大小写。询问 = 弹人工确认卡（「本次会话内始终允许」按规则记忆，不放大到全部命令）；拒绝 = 硬拒落审计链。判决 100% 落审计链。
      </p>
      <div className="rules">
        {cmdRules.length === 0 && <p className="dim">无命令规则。</p>}
        {cmdRules.map((r, i) => (
          <div key={r.id} className="rule-row">
            <span className="idx">{i === 0 ? '最先匹配' : '#' + (i + 1)}</span>
            {r.preset && <span className="tag ok">预设</span>}
            <code className="path">
              {r.pattern}
              {r.note ? ` · ${r.note}` : ''}
            </code>
            <span className="tier">
              <select value={r.kind} onChange={(e) => { setCmdRules((prev) => prev.map((x, xi) => (xi === i ? { ...x, kind: e.target.value as 'prefix' | 'regex' } : x))); setCmdDirty(true) }}>
                <option value="prefix">前缀</option>
                <option value="regex">正则</option>
              </select>
            </span>
            <span className="tier">
              <select value={r.tier} onChange={(e) => { setCmdRules((prev) => prev.map((x, xi) => (xi === i ? { ...x, tier: e.target.value as 'allow' | 'ask' | 'deny' } : x))); setCmdDirty(true) }}>
                <option value="allow">允许</option>
                <option value="ask">询问</option>
                <option value="deny">拒绝</option>
              </select>
            </span>
            <span className="ops">
              <button className="mini" disabled={i === 0} onClick={() => moveCmd(i, -1)}>▲</button>
              <button className="mini" disabled={i === cmdRules.length - 1} onClick={() => moveCmd(i, 1)}>▼</button>
              <button className="mini danger" onClick={() => removeCmd(i)}>✕</button>
            </span>
          </div>
        ))}
      </div>
      <div className="row">
        <button className="btn primary" disabled={!cmdDirty} onClick={() => void saveCmdRules()}>
          {cmdDirty ? '● 保存命令规则' : '保存命令规则'}
        </button>
        <button className="btn" onClick={() => void resetCmdRules()}>
          ↺ 重置命令规则
        </button>
      </div>

      <h3>自动备份</h3>
      {settings && (
        <div className="row wrap">
          <label className="inline">
            <input
              type="checkbox"
              checked={settings.autoBackup.enabled}
              onChange={(e) => void saveSettings({ autoBackup: { enabled: e.target.checked } })}
            />
            fs_write 覆盖前 / fs_delete 删除前自动备份原件（备份失败则变更不落盘——先保后变）
          </label>
          <label className="inline">
            备份总上限
            <input
              type="number"
              min={1}
              max={1024 * 1024}
              value={quotaInput}
              style={{ width: 90 }}
              onChange={(e) => setQuotaInput(e.target.value)}
            />
            MB · LRU 淘汰
            <button
              className="btn"
              onClick={() => void saveSettings({ autoBackup: { maxTotalBytes: Math.max(1, Number(quotaInput) || 1) * 1024 * 1024 } })}
            >
              应用上限
            </button>
          </label>
          <button className="btn" onClick={() => void window.car.openBackupDir()}>
            打开备份目录
          </button>
        </div>
      )}

      <h3>新建会话默认策略</h3>
      {settings && (
        <div className="row">
          <select
            value={settings.sessionDefaultPolicy}
            onChange={(e) => void saveSettings({ sessionDefaultPolicy: e.target.value as 'default' | 'readonly' })}
          >
            <option value="default">默认安全（白名单外弹审批门）</option>
            <option value="readonly">只读模式（写/删一律拒绝留痕）</option>
          </select>
          <span className="dim">「会话内放行」仅可在会话内切换（chat 工具栏策略菜单），不作为出厂默认。</span>
        </div>
      )}
      {/* 0.36.1（清单 D6）：已知局限声明——fs 规则（含 .car 拒绝红线）只管 fs_* 工具，shell 与 PTC worker 不经规则面 */}
      <p className="dim" data-testid="d6-bash-boundary-note">
        已知局限（D6）：「会话内放行」或单次批准后的 <code>bash_run</code> 没有文件系统边界——文件规则
        （含 <code>.car\</code> 拒绝红线）只约束 fs_* 工具，shell 可以直接改写工作区外的文件，以及
        <code>.car\memory</code> 与 <code>.car\sessions</code>（审计链本体）；命令安全规则只按命令内容判
        deny / ask，不是沙盒。PTC 子代理的 <code>run_code</code> 同理（worker 内有完整 Node）。
      </p>

      {/* C9（G-1 · D-V17-2）：bash env 继承声明（单用户桌面默认信任模型——行为零改动，仅文案） */}
      <p className="dim">
        只读模式声明面：write 类工具不出站（模型不见写面——被拒写调用空烧归零）；bash 工具继承宿主环境变量
        （单用户桌面默认信任模型——声明面见《O-0-O-1 执行边界责任与env传递对照审计》2026-11-22；allowlist 评估在册 v0.17 盘点 G-1）。
      </p>

      <h3>受控浏览器（缺省关）</h3>
      <p className="dim">
        Agent 操控受控浏览器窗口（与日常浏览器隔离——专属 partition 登录态持久复用/按账号分片）；工具
        browser_open/browser_read/browser_act 均过授权门：目标域名过网络轴（白名单外首次人审 +
        同域免审——域名粒度授权记录跨宿主重启存活、派发前现读盘撤销立即生效），只读策略下白名单外硬拒；
        browser_act 高危动作（提交/支付/发送/删除类）恒弹人工确认卡；登录页/验证码/扫码触发 HITL 接管
        （确定性特征探测，5 分钟超时转 waiting）；browser/* 全落审计链。CDP 仅绑 127.0.0.1（启动期开关——切换后重启宿主生效）。
        browser_shot 截图证据落受管目录（不触碰工作区），判定走 visual 子代理档（§4.8 视觉验收）。
      </p>
      {browserError && (
        <div className="error" role="alert">
          {browserError}
        </div>
      )}
      {browserState && (
        <div className={`banner ${browserState.enabled ? (browserState.restartRequired ? '' : 'ok') : ''}`} style={{ margin: '6px 0' }}>
          <b>{browserState.enabled ? '已启用' : '已关闭'}</b>
          {' · '}
          {browserState.restartRequired
            ? `⚠ 须重启宿主生效（CDP ${browserState.cdpPort} 未随本进程启动）`
            : browserState.cdpPortActive
              ? `CDP ${browserState.cdpPort}（loopback）在位`
              : 'CDP 端口未随本进程启动（重启后生效）'}
        </div>
      )}
      <div className="row wrap">
        <button
          className={`btn ${browserState?.enabled ? 'danger' : 'primary'}`}
          onClick={() => void toggleBrowser()}
        >
          {browserState?.enabled ? '关闭浏览器操控' : '启用浏览器操控'}
        </button>
        <button className="btn" disabled={!browserState?.enabled} onClick={() => void clearBrowser(true, false)} title="清除受控 partition 的全部 Cookie（登录态销毁——显式动作）">
          清除 Cookie
        </button>
        <button className="btn" disabled={!browserState?.enabled} onClick={() => void clearBrowser(false, true)} title="清除受控 partition 缓存">
          清除缓存
        </button>
        <button
          className="btn"
          disabled={!browserState?.enabled}
          onClick={() => void revokeGrants()}
          title="清除浏览器网络授权记录（revoke——派发前现读盘，撤销立即生效；已派发输入不可撤销）"
        >
          清除授权记录
        </button>
        <button
          className="btn"
          disabled={(browserState?.evidenceCount ?? 0) === 0}
          onClick={() => void clearEvidence()}
          title="清除截图证据（userData/browser-shots 整目录——审计证据显式清除动作，非缓存驱逐）"
        >
          清除截图证据（{browserState?.evidenceCount ?? 0}）
        </button>
      </div>
    </section>
  )
}
