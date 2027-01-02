import { useCallback, useEffect, useState } from 'react'
import type { ContinuationSettingsDTO, ContinuationSettingsPatch, DeliverySettingsDTO, DoctorRowDTO, EndpointListDTO, KeepAliveDTO, ModelMetaDTO, SessionStorageDTO, WorkspaceInfo } from '../../shared/ipc-contract'
import { COMPACTION_THRESHOLD_PCT } from '../../shared/compaction-policy'
import { EndpointWizard } from '../wizard/EndpointWizard'
import {
  ACTION_LABEL,
  ACTION_ORDER,
  DEFAULT_BINDINGS,
  comboOf,
  formatCombo,
  isDefaultBinding,
  readBindings,
  resetAction,
  resetAll,
  validateRebind,
  writeBindings,
  type Combo,
  type KeyAction,
} from '../keybindings.ts'
import type { KV } from '../kv.ts'

/** CR-1：数值设置格（失焦 / 回车提交；越界或非整数回显原值——不静默改写） */
function NumField({ label, value, min, max, onSave }: { label: string; value: number; min: number; max: number; onSave: (n: number) => Promise<void> }) {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => setDraft(String(value)), [value])
  const commit = () => {
    const n = Number(draft)
    if (Number.isInteger(n) && n >= min && n <= max && n !== value) void onSave(n)
    else setDraft(String(value))
  }
  return (
    <label style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
      {label}
      <input className="mono" type="number" min={min} max={max} value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') commit() }} style={{ width: 72 }} />
    </label>
  )
}

/** 端侧偏好存储（隐私模式 / 配额满 = null 或抛——降级不阻塞） */
function kvStore(): KV | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

/**
 * S4-S2 设置/诊断（立项书 F-D5）：doctor 全项（凭据在位/LLM 连通性/seam——值不打印）
 * + 自定义模型端点（Base URL + Model ID + Key + 可选上下文窗口声明——safeStorage 加密落盘，
 * Key 经 main 解密后内存推宿主装配；渲染层只见「已配置」态，Key 永不回显——N-D1）。
 * K6-ME（多端点）：端点列表（各槽各 URL 各 Key）+ 新增/编辑/删除/切换使用中；save 即激活。
 */

export function SettingsView({ selected, onEndpointChanged, onKeybindingsChanged }: { selected?: WorkspaceInfo | null; onEndpointChanged?: () => void; onKeybindingsChanged?: () => void }) {
  const [rows, setRows] = useState<DoctorRowDTO[] | null>(null)
  const [epList, setEpList] = useState<EndpointListDTO | null>(null)
  const [meta, setMeta] = useState<Record<string, ModelMetaDTO> | null>(null)
  // 编辑器状态：editingId = null → 新增模式；非空 → 编辑该槽（save 带 endpointId，Key 可留空沿用）
  const [editingId, setEditingId] = useState<string | null>(null)
  const [baseUrl, setBaseUrl] = useState('')
  const [key, setKey] = useState('')
  // K5-F：端点模型列表（一 URL 多模型——Claude Code 式；首行 = 装配锚点模型）
  const [models, setModels] = useState<Array<{ id: string; win: string }>>([{ id: '', win: '' }])
  // K5-D（V2）：适配器族（openai-compat | anthropic——anthropic 网关端点路线，缺省 openai-compat）
  const [adapterId, setAdapterId] = useState<'openai-compat' | 'anthropic'>('openai-compat')
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // C4 向导：端点配置向导激活态（向导 = 表单引导层——表单保留为专家路径）
  const [wizardOpen, setWizardOpen] = useState(false)
  // v0.20 批三：会话/日志存储全局数据根（null = 缺省档；历史根冻结在册）
  const [storage, setStorage] = useState<SessionStorageDTO | null>(null)
  // CR-1（0.26.0）：连续执行设置（Run 预算 / 止损阈值——userData，端侧元数据不落链）
  const [cont, setCont] = useState<ContinuationSettingsDTO | null>(null)
  // DL 批：交付层设置（Run 结束后桌面通知终态——缺省关；关 = 无登记零漂移）
  const [delivery, setDelivery] = useState<DeliverySettingsDTO | null>(null)
  // OR-A1：关窗保活开关（缺省关——关闭态关窗即退出，与现状一致）
  const [keepAlive, setKeepAlive] = useState<KeepAliveDTO | null>(null)
  // VB2 批二：当前选中工作区的独立验收开关（文件类契约来源——技能随附 / 工作区默认 GOALS.md——须它开启；null = 无选中工作区 / 未读到）
  const [wsAcceptance, setWsAcceptance] = useState<boolean | null>(null)
  // 0.26.0 批 C（ZS-10）：快捷键重绑——偏好落 localStorage（端侧元数据，不落链）
  const [bindings, setBindings] = useState<Record<KeyAction, Combo>>(() => readBindings(kvStore()))
  const [capturing, setCapturing] = useState<KeyAction | null>(null)
  const [bindMsg, setBindMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null)

  const commitBindings = useCallback(
    (next: Record<KeyAction, Combo>, text: string) => {
      setBindings(next)
      writeBindings(kvStore(), next)
      setBindMsg({ tone: 'ok', text })
      onKeybindingsChanged?.()
    },
    [onKeybindingsChanged],
  )

  // 捕获态：下一次按键即候选组合键；捕获期吃掉事件（全局快捷键不得同时触发），Esc = 取消
  useEffect(() => {
    if (!capturing) return
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setCapturing(null)
        setBindMsg({ tone: 'ok', text: `已取消「${ACTION_LABEL[capturing]}」的改键` })
        return
      }
      const r = validateRebind(bindings, capturing, comboOf(e))
      setCapturing(null)
      if (!r.ok) {
        // 冲突即拒——明示占用者，不静默覆盖
        setBindMsg({ tone: 'err', text: r.reason })
        return
      }
      commitBindings(r.bindings, `「${ACTION_LABEL[capturing]}」已改为 ${formatCombo(r.bindings[capturing])}`)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [capturing, bindings, commitBindings])

  const loadStorage = useCallback(async () => {
    try {
      setStorage(await window.car.sessionStorageGet())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  const changeStorageRoot = useCallback(async () => {
    setError(null)
    setStatus(null)
    try {
      const picked = await window.car.sessionStoragePick()
      if (picked === null) return // 用户取消
      const next = await window.car.sessionStorageSet(picked)
      setStorage(next)
      setStatus(`数据根已改道 ${next.dataRoot}——改道仅对新会话生效，已有会话原地冻结续写`)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  const resetStorageRoot = useCallback(async () => {
    setError(null)
    setStatus(null)
    try {
      const next = await window.car.sessionStorageSet(null)
      setStorage(next)
      setStatus('已恢复缺省档（各工作区就地 .car/sessions/）——改道仅对新会话生效，历史根冻结会话仍可读')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  const loadContinuation = useCallback(async () => {
    try {
      setCont(await window.car.continuationSettingsGet())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  const saveContinuation = useCallback(async (patch: ContinuationSettingsPatch) => {
    setError(null)
    setStatus(null)
    try {
      setCont(await window.car.continuationSettingsSet(patch))
      setStatus('连续执行设置已保存——对下一个检查点即生效')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    void loadContinuation()
    void window.car
      .deliverySettingsGet()
      .then(setDelivery)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
    void window.car
      .keepAliveGet()
      .then(setKeepAlive)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
  }, [loadContinuation])

  const saveDelivery = useCallback(async (patch: { desktopNotify?: boolean }) => {
    setError(null)
    setStatus(null)
    try {
      setDelivery(await window.car.deliverySettingsSet(patch))
      setStatus('交付层设置已保存——对下一次发送的消息即生效')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  // OR-A1：关窗保活开关——即时生效（开 = 托盘常驻、关窗不退出；关 = 恢复关窗即退出）
  const saveKeepAlive = useCallback(async (enabled: boolean) => {
    setError(null)
    setStatus(null)
    try {
      setKeepAlive(await window.car.keepAliveSet(enabled))
      setStatus(enabled ? '关窗保活已开启——关闭全部窗口后托盘常驻、宿主继续运行' : '关窗保活已关闭——关闭全部窗口即退出')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  // VB2 批二：工作区级验收开关（按选中工作区读写；工作区切换 = 重新读——与诊断目标同步）
  const loadWsAcceptance = useCallback(async (workspaceId: string) => {
    try {
      setWsAcceptance((await window.car.acceptanceWsGet(workspaceId)).enabled)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  const saveWsAcceptance = useCallback(async (workspaceId: string, enabled: boolean) => {
    setError(null)
    setStatus(null)
    try {
      setWsAcceptance((await window.car.acceptanceWsSet(workspaceId, enabled)).enabled)
      setStatus(enabled ? '本工作区的文件类验收契约已启用——对下一个收口的任务即生效' : '本工作区的文件类验收契约已停用（会话里显式设置的契约不受影响）')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    if (selected?.id) void loadWsAcceptance(selected.id)
    else setWsAcceptance(null)
  }, [loadWsAcceptance, selected?.id])

  const load = useCallback(async () => {
    setError(null)
    try {
      const list = await window.car.credentialsList()
      setEpList(list)
      // 编辑中槽被外部删除（另一窗/清空）→ 表单回到新增模式
      setEditingId((cur) => (cur && list.endpoints.some((e) => e.id === cur) ? cur : null))
      const m = await window.car.modelsMeta()
      setMeta(m.meta)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  const runDoctor = useCallback(async () => {
    setError(null)
    setBusy(true)
    try {
      const r = await window.car.doctorRun(selected?.id)
      setRows(r.rows)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    void load()
    void runDoctor()
    void loadStorage()
    // 工作区切换 = 诊断目标变化（adapterId/凭据键名/连通性 baseUrl 随工作区 car.config）
  }, [load, runDoctor, loadStorage, selected?.id])

  /** 编辑某槽：表单回填（Key 永不回显——留空即沿用） */
  const startEdit = (id: string) => {
    const ep = epList?.endpoints.find((e) => e.id === id)
    if (!ep) return
    setEditingId(ep.id)
    setBaseUrl(ep.baseUrl)
    setAdapterId(ep.adapterId)
    setModels(ep.models.map((m) => ({ id: m.id, win: m.contextWindow ? String(Math.round(m.contextWindow / 1000)) : '' })))
    setKey('')
    setError(null)
    setStatus(null)
  }

  /** 新增模式：清空表单 */
  const startAdd = () => {
    setEditingId(null)
    setBaseUrl('')
    setAdapterId('openai-compat')
    setModels([{ id: '', win: '' }])
    setKey('')
    setError(null)
    setStatus(null)
  }

  const save = async () => {
    setError(null)
    setStatus(null)
    try {
      // K5-F：模型列表（去空行；首行 = 装配锚点）；Key 留空 = 沿用该端点已存加密 Key（改模型不重输 Key）
      const list = models.map((m) => ({ id: m.id.trim(), win: m.win.trim() })).filter((m) => m.id)
      if (!list.length) throw new Error('CAR-E-DESKTOP: 至少填写一个模型 ID（首行为装配锚点）')
      const ep = await window.car.credentialsSave({
        ...(editingId ? { endpointId: editingId } : {}),
        baseUrl: baseUrl.trim(),
        adapterId,
        models: list.map((m) => ({
          id: m.id,
          // 窗口单位换算：输入框标签是「窗口 k」，宿主 contextWindow 是 token 绝对值（1018 终验红条）
          ...(m.win ? { contextWindow: Number(m.win) * 1000 } : {}),
        })),
        ...(key.trim() ? { key: key.trim() } : {}),
      })
      setEditingId(ep.id ?? null)
      setKey('') // Key 不回显（值不打印红线）
      await load()
      setStatus('端点已保存（safeStorage 加密）并推宿主装配——新会话生效')
      onEndpointChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const removeEndpoint = async (id: string) => {
    setError(null)
    setStatus(null)
    try {
      const r = await window.car.credentialsRemove(id)
      if (editingId === id) startAdd()
      await load()
      setStatus(r.activeId ? '端点已删除——装配切换至剩余第一项' : '端点已删除——装配回退 car.config llm')
      onEndpointChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const activate = async (id: string) => {
    setError(null)
    setStatus(null)
    try {
      await window.car.credentialsActivate(id)
      await load()
      setStatus('已切换使用端点并推宿主装配——新会话生效')
      onEndpointChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const clearAll = async () => {
    setError(null)
    setStatus(null)
    try {
      await window.car.credentialsClear()
      startAdd()
      await load()
      setStatus('已清除全部端点——装配回退 car.config llm')
      onEndpointChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <section className="card viewcard">
      <h2>工作区与诊断</h2>
      <p className="dim">与 CLI 共享 car.config.ts · doctor 全项（值不打印）· 自定义模型端点（safeStorage 加密落盘——N-D1）</p>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
      {status && <div className="status">{status}</div>}

      <h3>doctor</h3>
      <button className="btn" style={{ margin: '8px 0' }} disabled={busy} onClick={() => void runDoctor()}>
        {busy ? '诊断中…' : '▶ 运行 doctor'}
      </button>
      {rows?.map((r, i) => (
        <div key={i} className={`banner ${r.ok ? 'ok' : 'err'}`} style={{ margin: '6px 0' }}>
          <b>{r.label}</b> · {r.ok ? '✓' : '✕'} {r.detail}
        </div>
      ))}

      <h3>会话与日志存储（全局数据根——v0.20 批三）</h3>
      <p className="dim" style={{ margin: '4px 0' }}>
        会话 JSONL = 会话本体与审计日志同一文件。缺省 = 各工作区就地 <code>.car/sessions/</code>（现状零变化）；
        改道仅对<b>新会话</b>生效——已有会话原地冻结续写（审计链不断），历史根只读扫描在册；
        索引/记忆/能力库仍随工作区 <code>.car/</code>。无需重启。
      </p>
      {storage && (
        <div className="banner" style={{ margin: '6px 0', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ flex: 1, minWidth: 240 }}>
            <b>［当前］</b>
            {storage.dataRoot === null ? '缺省档（各工作区就地 .car/sessions/）' : <code className="mono">{storage.dataRoot}</code>}
            {storage.dataRootHistory.length > 0 && ` · 历史在册 ${storage.dataRootHistory.length} 个（冻结会话仍可读）`}
          </span>
          {storage.dataRoot !== null && (
            <button className="btn" onClick={() => void resetStorageRoot()} title="恢复缺省档（就地 .car/）；历史根保留在册——冻结会话仍可读">
              恢复默认
            </button>
          )}
          <button className="btn" onClick={() => void changeStorageRoot()} title="选择新的数据根目录（改道仅对新会话生效；已有会话原地冻结续写）">
            修改…
          </button>
        </div>
      )}

      <h3>连续执行（长任务自动续轮）</h3>
      <p className="dim" style={{ margin: '4px 0' }}>
        一次用户意图 = 一个 Run：回合收口后自动排下一轮继续执行，直到任务完成、预算触达、连续无进展或你停止；
        止损时消息流里写明原因。预算四维任一触达即停。续轮还没开跑时，你新发的消息优先执行。
      </p>
      {cont && (
        <div className="banner" style={{ margin: '6px 0', display: 'grid', gap: 6 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={cont.mode === 'auto'} onChange={(e) => void saveContinuation({ mode: e.target.checked ? 'auto' : 'off' })} />
            自动续轮（关闭 = 达到单回合步数上限即停，由你手动继续）
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={cont.wrapup} onChange={(e) => void saveContinuation({ wrapup: e.target.checked })} />
            收尾轮（自动止损后让模型交代「已完成 / 未完成 / 如何验证 / 需要你做什么」，不再续跑）
          </label>
          {/* VB 批（Q-VB-6 缺省关）：独立验收器——模型说「做完了」时由只读验收器对照冻结契约核验；无契约的 Run 不验收 */}
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={cont.acceptance.enabled} onChange={(e) => void saveContinuation({ acceptance: { enabled: e.target.checked } })} />
            独立验收器（关闭 = 现状；开启 = 有验收契约的任务在收口前由只读验收器核验，未通过带意见续修；缺省关）
          </label>
          {/* VB2 批二：工作区级开关——文件类契约来源（技能随附 / 工作区默认 GOALS.md）须该工作区显式开启；工作区内容不能自己决定要不要跑验收 */}
          {selected && wsAcceptance !== null && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 24 }} title="只影响当前工作区：开启后 .car/GOALS.md 与技能随附的 GOALS.md 才作为验收契约；会话里显式设置的契约不受此开关约束">
              <input type="checkbox" checked={wsAcceptance} disabled={!cont.acceptance.enabled} onChange={(e) => void saveWsAcceptance(selected.id, e.target.checked)} />
              本工作区启用文件类验收契约（<code>{selected.name}</code>——工作区默认 <code>.car/GOALS.md</code> 与技能随附 GOALS.md 才生效；契约里的验证命令会在工作区外的临时副本里重跑，逐条过命令安全规则）
            </label>
          )}
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <NumField label="验收重试上限" value={cont.acceptance.retriesMax} min={1} max={3} onSave={(n) => saveContinuation({ acceptance: { retriesMax: n } })} />
            <NumField label="边界等待上限（分钟）" value={Math.round(cont.acceptance.holdMaxMs / 60_000)} min={1} max={120}
              onSave={(n) => saveContinuation({ acceptance: { holdMaxMs: n * 60_000 } })} />
          </div>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <NumField label="轮次上限" value={cont.budget.maxRounds} min={1} max={64} onSave={(n) => saveContinuation({ budget: { maxRounds: n } })} />
            <NumField label="步数预算" value={cont.budget.maxSteps} min={1} max={4096} onSave={(n) => saveContinuation({ budget: { maxSteps: n } })} />
            <NumField label="时间预算（分钟）" value={Math.round(cont.budget.maxWallClockMs / 60_000)} min={1} max={480}
              onSave={(n) => saveContinuation({ budget: { maxWallClockMs: n * 60_000 } })} />
            <NumField label="请求预算" value={cont.budget.maxRequests} min={1} max={2048} onSave={(n) => saveContinuation({ budget: { maxRequests: n } })} />
            <NumField label="检查点间隔（步）" value={cont.budget.checkpointEverySteps} min={1} max={200} onSave={(n) => saveContinuation({ budget: { checkpointEverySteps: n } })} />
          </div>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <NumField label="连续无进展检查点数" value={cont.stallCheckpoints} min={1} max={10} onSave={(n) => saveContinuation({ stallCheckpoints: n })} />
            <NumField label="授权被拒上限" value={cont.denyBudget} min={1} max={100} onSave={(n) => saveContinuation({ denyBudget: n })} />
            <NumField label="自动重试次数" value={cont.maxRetries} min={1} max={3} onSave={(n) => saveContinuation({ maxRetries: n })} />
          </div>
        </div>
      )}

      {/* DL 批：交付层——缺省关；开启 = 每次发送为本 Run 登记一条桌面通知交付，Run 收口后补发终态（恰好一次） */}
      <h3>交付层（任务终态补发）</h3>
      <p className="dim" style={{ margin: '4px 0' }}>
        开启后，每次发送的消息在任务收口（完成 / 止损 / 验收挂起）时把终态结论推到桌面系统通知（点击回到会话）。
        只补终态文字、恰好补一次：发送结果不确定就停试留痕（宁可漏发不可重发）；你撤回的输入、已删除的会话不再补发。
      </p>
      {delivery && (
        <div className="banner" style={{ margin: '6px 0', display: 'grid', gap: 6 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={delivery.desktopNotify} onChange={(e) => void saveDelivery({ desktopNotify: e.target.checked })} />
            任务收口后桌面通知终态（关闭 = 不登记、不补发；缺省关）
          </label>
        </div>
      )}

      {/* OR-A1：关窗保活（清单 H10 = Q-OR-1 立项最小；缺省关 = 关窗即退出，与现状一致） */}
      <h3>关窗保活（长任务后台运行）</h3>
      <p className="dim" style={{ margin: '4px 0' }}>
        开启后，关闭全部窗口不退出应用——托盘常驻、宿主继续运行长任务；重开窗口附着同一宿主代次（链不丢）。
        退出走托盘「退出」菜单（在途回合先收口落盘再退出）。后台回合完成的桌面通知由上方「交付层」开关承载（缺省关）。
      </p>
      {keepAlive && (
        <div className="banner" style={{ margin: '6px 0', display: 'grid', gap: 6 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={keepAlive.enabled} onChange={(e) => void saveKeepAlive(e.target.checked)} />
            关闭全部窗口后保持运行（关闭 = 关窗即退出；缺省关）
          </label>
        </div>
      )}

      <h3>自定义模型端点（多端点——一个 URL 一个端点，各配各的模型）</h3>
      {/* K6-ME：端点列表（各槽 id/baseUrl/adapter/模型——不含 Key） */}
      {epList && epList.endpoints.length > 0 && (
        <div style={{ margin: '8px 0' }}>
          {epList.endpoints.map((ep) => {
            const active = ep.id === epList.activeId
            return (
              <div key={ep.id} className={`banner ${active ? 'ok' : ''}`} style={{ margin: '6px 0', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ flex: 1, minWidth: 240 }}>
                  {active && <b>［使用中］</b>}
                  <code className="mono">{ep.baseUrl}</code>
                  {` · ${ep.adapterId === 'anthropic' ? 'Anthropic 形态' : 'OpenAI 兼容'}`}
                  {` · 模型：${ep.models.map((m) => m.id + (m.contextWindow ? `(${Math.round(m.contextWindow / 1000)}k)` : '')).join('、')}`}
                </span>
                {!active && (
                  <button className="btn" onClick={() => void activate(ep.id)} title="切换为使用中（装配推宿主——新会话生效）">
                    设为使用
                  </button>
                )}
                <button className="btn" onClick={() => startEdit(ep.id)} title="编辑该端点（Base URL/模型/Key——Key 留空沿用）">
                  编辑
                </button>
                <button className="btn danger" onClick={() => void removeEndpoint(ep.id)} title="删除该端点；删的是使用中端点时装配回退剩余第一项">
                  删除
                </button>
              </div>
            )
          })}
        </div>
      )}
      <div className="row wrap">
        <button className="btn" onClick={startAdd} title="新增一个自定义端点（不同 URL 各配各的模型）">
          ＋ 新端点
        </button>
        <button
          className="btn"
          onClick={() => { setWizardOpen(true); setStatus(null); setError(null) }}
          title="端点配置向导（协议六条：探针先行 / 一次一问 / ≤300 字 / 密钥不进对话 / 先计划后执行 / 全程留痕）"
        >
          ⌁ 向导新增
        </button>
        <span className="dim">{wizardOpen ? '向导模式（表单专家路径可随时切换回）' : editingId ? '正在编辑已有端点' : '正在新增端点（保存后自动设为使用中）'}</span>
      </div>
      {wizardOpen && (
        <EndpointWizard
          onCancel={() => setWizardOpen(false)}
          onDone={(msg) => { setWizardOpen(false); setStatus(msg); void load() }}
          onEndpointChanged={onEndpointChanged}
        />
      )}
      {!wizardOpen && (
      <>
      <div className="row wrap">
        <select value={adapterId} onChange={(e) => setAdapterId(e.target.value === 'anthropic' ? 'anthropic' : 'openai-compat')} style={{ width: 150 }} title="适配器族：OpenAI 兼容 = /chat/completions；Anthropic = /v1/messages（Claude Code 型网关，baseUrl 不带 /v1）">
          <option value="openai-compat">OpenAI 兼容</option>
          <option value="anthropic">Anthropic 形态</option>
        </select>
        <input className="grow mono" placeholder={adapterId === 'anthropic' ? 'Base URL（https://… 不带 /v1）' : 'Base URL（https://… OpenAI 兼容）'} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
        <input placeholder={editingId ? 'API Key（留空沿用该端点已存 Key）' : 'API Key（必填）'} type="password" value={key} style={{ width: 190 }} onChange={(e) => setKey(e.target.value)} />
      </div>
      <div style={{ margin: '8px 0' }}>
        <div className="dim" style={{ marginBottom: 4 }}>模型列表（首行为装配锚点——新建会话的默认模型；窗口 k 可选，声明后选中即武装 ctx 百分比与压缩阈值 floor(k×1000×{COMPACTION_THRESHOLD_PCT}%)——滑窗口径网关建议声明网关口径等效窗口，见 doctor「压缩武装」行）</div>
        {models.map((m, i) => (
          <div key={i} className="row wrap" style={{ marginBottom: 4 }}>
            <input className="mono" placeholder={`模型 ID${i === 0 ? '（锚点）' : ''}`} value={m.id} style={{ width: 240 }} onChange={(e) => setModels(models.map((x, j) => (j === i ? { ...x, id: e.target.value } : x)))} />
            <input placeholder="窗口 k（可选）" value={m.win} style={{ width: 110 }} onChange={(e) => setModels(models.map((x, j) => (j === i ? { ...x, win: e.target.value.replace(/[^0-9]/g, '') } : x)))} />
            {i === 0 ? (
              <button className="btn" onClick={() => setModels([...models, { id: '', win: '' }])} title="追加模型（同一 URL 下的另一个模型 ID）">＋ 模型</button>
            ) : (
              <button className="btn danger" onClick={() => setModels(models.filter((_, j) => j !== i))} title="移除该模型">✕</button>
            )}
          </div>
        ))}
      </div>
      <div className="row wrap">
        <button
          className="btn primary"
          disabled={!baseUrl.trim() || models.every((m) => !m.id.trim()) || (!key.trim() && !editingId)}
          onClick={() => void save()}
          title="保存 = safeStorage 加密落盘 + 设为使用中 + 推宿主装配（新会话生效）；新增端点必须填 Key，编辑已有端点可留空沿用该端点的 Key"
        >
          {editingId ? '保存并使用' : '新增并使用'}
        </button>
        <button className="btn danger" disabled={!epList || epList.endpoints.length === 0} onClick={() => void clearAll()}>
          清除全部端点
        </button>
      </div>
      <p className="dim">优先级 = 使用中的自定义端点 &gt; car.config llm（R-D6）· 多端点各槽各 Key，均经 safeStorage 加密（新增必填，编辑可留空沿用该槽 Key）、解密后仅内存推宿主装配（不落盘、不回显、不打印）· Anthropic 形态 = Claude Code 型网关（商汤等）：baseUrl 不带 /v1、Key 走 ANTHROPIC_API_KEY 通道 · 窗口声明可选——无值时该模型 ctx 百分比不显示、压缩 token 阈值不武装（禁估算）。</p>
      </>
      )}

      <h3>快捷键（ZS-10 最小集 · 重绑）</h3>
      <p className="dim" style={{ margin: '4px 0' }}>
        规则：<b>冲突即拒</b>（撞其它动作的键位直接拒绝并点名占用者，不静默覆盖）·
        <b>默认键位不可被其它功能占用</b>（即使占用者已改走）· 不接受纯打字键（Esc 例外）·
        输入框内只放行 Ctrl+Enter / Esc / Ctrl+F，其余键位在输入框里不抢打字。偏好落 localStorage（端侧元数据，不落链）。
      </p>
      {bindMsg && (
        <div className={`banner ${bindMsg.tone === 'err' ? 'err' : 'ok'}`} role="alert" style={{ margin: '6px 0' }}>
          {bindMsg.text}
        </div>
      )}
      <div style={{ margin: '8px 0' }}>
        {ACTION_ORDER.map((a) => (
          <div
            key={a}
            data-testid={`keybind-row-${a}`}
            className={`banner ${capturing === a ? 'ok' : ''}`}
            style={{ margin: '4px 0', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
          >
            <span style={{ flex: 1, minWidth: 220 }}>
              <b>{ACTION_LABEL[a]}</b> · <code className="mono">{formatCombo(bindings[a])}</code>
              {!isDefaultBinding(a, bindings[a]) && <span className="dim"> · 已改绑（默认 {formatCombo(DEFAULT_BINDINGS[a])}）</span>}
            </span>
            <button className="btn" onClick={() => { setCapturing(a); setBindMsg(null) }} title="按下要绑定的组合键；Esc 取消">
              {capturing === a ? '按下组合键…（Esc 取消）' : '改键'}
            </button>
            {!isDefaultBinding(a, bindings[a]) && (
              <button className="btn" onClick={() => commitBindings(resetAction(bindings, a), `「${ACTION_LABEL[a]}」已恢复默认 ${formatCombo(DEFAULT_BINDINGS[a])}`)} title="只恢复这一项">
                恢复默认
              </button>
            )}
          </div>
        ))}
      </div>
      <div className="row wrap">
        <button className="btn danger" onClick={() => commitBindings(resetAll(), '全部快捷键已恢复默认')} title="六组全部回到默认键位">
          全部恢复默认
        </button>
      </div>

      <h3>内置模型元数据</h3>
      <table className="mtable">
        <thead>
          <tr>
            <th>模型</th>
            <th>上下文窗口</th>
            <th>思考档位</th>
          </tr>
        </thead>
        <tbody>
          {meta === null && (
            <tr>
              <td colSpan={3} className="dim">
                载入中…
              </td>
            </tr>
          )}
          {meta &&
            Object.entries(meta).map(([model, m]) => (
              <tr key={model}>
                <td>
                  <b>{m.label}</b>
                  <small className="mono"> {model}</small>
                </td>
                <td>{Math.round(m.contextWindow / 1000)}k</td>
                <td>{m.thinking === 'none' ? '非思考档' : '深度思考（模型级）'}</td>
              </tr>
            ))}
        </tbody>
      </table>
    </section>
  )
}
