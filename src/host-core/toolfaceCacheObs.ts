/**
 * AT-1（清单 H26 = A 立项，2027-01-02 用户令「开工」）· 工具面前缀稳定性观测——《Agent工具系统借鉴与CAR对照
 * 设计-2026-12-31》§4（挂靠 D-48 P1/P2 prompt cache + F7 工具面摘挂留痕）
 *
 * 缺口（设计 §4.2）：anthropic 出站体只在 system 挂 `cache_control: ephemeral` 断点，而按 Anthropic 文档的缓存前缀层级
 * [tools → system → messages]，断点所缓存的前缀 = [tools + system]（tools 自身无断点）。F7（0.37.0）起工具面在会话中
 * 确实会变（知识工具开关摘挂 / 只读策略裁剪 / 插件装载）——文档口径下每次变更都击穿前缀 → 其后首个请求缓存重建；
 * 此前无关联观测，命中率静默下降无人知。
 *
 * **真网关实证（2027-01-02 落码前无头探针，tokenhub / deepseek-flash，内核 src 直跑 = CAR 同形出站，6 请求）**：
 *  - R2 同前缀续聊 read=3584（前缀命中成立）；R6 只改 system 一字 read=0（击穿可检出、system 在前缀内）；
 *  - **R3 / R5 改 tools 后 read 不降**（按工具集量化 3584 / 3712，64 token 块粒度）= 该网关上摘挂工具**不**击穿缓存——
 *    工具定义不在所缓存前缀的 system 段之前（兼容层把 tools 渲染在 system 之后 / 之外）；文档口径 tools→system 在此不成立；
 *  - `cache_creation_input_tokens` 恒 0（自动前缀缓存，不报显式创建）——「cacheCreation 尖峰」信号在该网关不存在，击穿
 *    的可观测形态 = cacheRead 掉 0。
 *  → 击穿与否**随网关而异**（真 Anthropic 端点按文档应击穿——本机无该端点、未实证）；本件因此只做观测不做行为，
 *  derived 判据取双信号以适配两种形态。探针与读数见落码记录。
 *
 * 口径（设计 §4.3；**零行为改动**——不改任何出站体）：
 *  - 稳定性断言在 spec（zb80 AT1-1）：无 toolface/change 的连续请求 tools 声明数组逐字节一致。生产侧不设运行时断言
 *    （断言失败即改行为）；纪律靠测试钉 + 内核 D-48 注记（llm.ts）；
 *  - 观测 = 旁车诊断行（**不进 SessionLog / 投影 / 快照**——D-48「传输层注解」同红线；F7 的 toolface/change 本身在链，
 *    本行只引用其 seq）：toolface/change 落链 → 登记「待观测」；其**之后发起**的首个请求的 usage 事件落链时写行
 *    （基线 = 该请求之前最近一次 usage；rebuilt = 双信号：读数 cacheCreation > 基线〔显式缓存创建网关〕或
 *    基线 cacheRead > 0 且读数 cacheRead = 0〔自动前缀缓存网关的击穿形态〕；基线缺席 / 基线无缓存活动且读数无创建 = null 不判）；
 *  - 零内容：只记计数与 seq——工具名 / 描述 / spec / 提示词一概不进；
 *  - 「之后发起」判据 = 请求代次（attachModelFn 每请求 +1）：变更时刻已在途的请求是按旧工具面出站的，其 usage
 *    **不归因**（只用来更新基线）——在途摘挂不误归；
 *  - 一条 toolface/change 一行：两次变更之间无请求 → 同一 usage 出两行（各引各的 changeSeq，读数相同）；
 *  - 连坐：CAR_LLM_PROMPT_CACHE=off（内核 promptCacheOff 同一 env 源、同读时刻）→ 不登记、不写行、不建文件（零残留）；
 *  - 存储 = `<userData>/toolface-cache-obs.jsonl`（JSONL 追加；行数上限 TOOLFACE_CACHE_OBS_MAX_ROWS，超限整写只留末
 *    TOOLFACE_CACHE_OBS_KEEP_ROWS 行——旁车文件不无界增长；坏行读入时跳过——诊断面不 fail、不阻塞会话；写失败吞并
 *    console.error——观测不得拖垮落链）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const TOOLFACE_CACHE_OBS_MAX_ROWS = 1000
export const TOOLFACE_CACHE_OBS_KEEP_ROWS = 500

export interface ToolfaceCacheUsageRef {
  usageSeq: number
  input: number
  cacheRead: number
  cacheCreation: number
}

export interface ToolfaceCacheObsRow {
  version: 1
  ts: number
  sessionId: string
  /** 触发的 toolface/change 事件 seq（链上引用——内容在链，本行不复制） */
  changeSeq: number
  /** 摘挂来源（ToolFaceSource 枚举值） */
  source: string
  /** 计数（零内容）：本次挂 / 摘的工具数 */
  added: number
  removed: number
  /** 变更后模型可见面 / 被藏面规模 */
  face: number
  hidden: number
  /** 基线 = 归因请求之前最近一次 usage（会话首个请求前摘挂 = null） */
  baseline: ToolfaceCacheUsageRef | null
  /** 变更后发起的首个请求的 usage（缓存读数事实源） */
  next: ToolfaceCacheUsageRef & { output: number }
  /**
   * 派生（双信号，cacheRebuiltAfterChange）：读数 cacheCreation > 基线 cacheCreation，或 基线 cacheRead > 0 且读数 cacheRead = 0。
   * 基线缺席 / 基线无缓存活动且读数无创建 = null（不判）。缓存 TTL 到期同样表现为 read 掉 0——本行是诊断线索不是判决。
   */
  rebuilt: boolean | null
}

/** 待观测的 toolface/change（SessionHandle 在变更落链时登记、usage 落链时结算） */
export interface ToolfaceCachePending {
  ts: number
  changeSeq: number
  source: string
  added: number
  removed: number
  face: number
  hidden: number
  baseline: ToolfaceCacheUsageRef | null
  /** 变更时刻的请求代次——同代次的 usage 属于在途（旧工具面）请求，不归因 */
  requestToken: number
}

export interface ToolfaceCacheObsSink {
  append(row: ToolfaceCacheObsRow): void
}

/** 连坐开关：与内核 promptCacheOff() 同一 env 源（llm.ts）——内核关缓存 = 桌面关观测 */
export function promptCacheObservationOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CAR_LLM_PROMPT_CACHE === 'off'
}

/** 从 usage 事件载荷取缓存读数（数字缺省 0——内核 chatStep 恒落数值；防御非数值载荷） */
export function usageCacheRef(e: { seq: number; payload: unknown }): ToolfaceCacheUsageRef & { output: number } {
  const p = (e.payload ?? {}) as Record<string, unknown>
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  return { usageSeq: e.seq, input: num(p['input']), cacheRead: num(p['cacheRead']), cacheCreation: num(p['cacheCreation']), output: num(p['output']) }
}

/** 基线引用（不带 output——基线只比缓存读数） */
export function usageBaselineRef(e: { seq: number; payload: unknown }): ToolfaceCacheUsageRef {
  const { output: _output, ...ref } = usageCacheRef(e)
  return ref
}

/** 结算：一行 toolface/cache-obs（rebuilt 双信号——见 ToolfaceCacheObsRow.rebuilt 注） */
export function deriveToolfaceCacheObsRow(sessionId: string, pending: ToolfaceCachePending, next: ReturnType<typeof usageCacheRef>): ToolfaceCacheObsRow {
  const b = pending.baseline
  const rebuilt = b === null ? null : cacheRebuiltAfterChange(b, next)
  return {
    version: 1,
    ts: pending.ts,
    sessionId,
    changeSeq: pending.changeSeq,
    source: pending.source,
    added: pending.added,
    removed: pending.removed,
    face: pending.face,
    hidden: pending.hidden,
    baseline: b ? { ...b } : null,
    next: { ...next },
    rebuilt,
  }
}

/**
 * 双信号判定（真网关实证两形态，见头注）：① 读数 cacheCreation > 基线（显式缓存创建网关的重建形态）；
 * ② 基线 cacheRead > 0 且读数 cacheRead = 0（自动前缀缓存网关的击穿形态——creation 恒 0，只能看 read 掉 0）。
 * 基线无缓存活动（read 0 且 creation 0）而读数也无创建 = null（无从判断）；其余 = false。
 */
export function cacheRebuiltAfterChange(baseline: ToolfaceCacheUsageRef, next: ToolfaceCacheUsageRef): boolean | null {
  if (next.cacheCreation > baseline.cacheCreation) return true
  if (baseline.cacheRead > 0 && next.cacheRead === 0) return true
  if (baseline.cacheRead === 0 && baseline.cacheCreation === 0) return null
  return false
}

export interface ToolfaceCacheObsStore extends ToolfaceCacheObsSink {
  /** 全部可读行（坏行跳过；按落盘序） */
  list(): ToolfaceCacheObsRow[]
  readonly file: string
}

export function createToolfaceCacheObsStore(
  userDataDir: string,
  limits: { maxRows?: number; keepRows?: number } = {},
): ToolfaceCacheObsStore {
  const file = path.join(userDataDir, 'toolface-cache-obs.jsonl')
  const maxRows = limits.maxRows ?? TOOLFACE_CACHE_OBS_MAX_ROWS
  const keepRows = limits.keepRows ?? TOOLFACE_CACHE_OBS_KEEP_ROWS

  function readLines(): string[] {
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8').split('\n').filter((l) => l.trim().length > 0)
  }
  function parseRow(line: string): ToolfaceCacheObsRow | null {
    try {
      const r = JSON.parse(line) as Partial<ToolfaceCacheObsRow>
      if (r.version !== 1 || typeof r.sessionId !== 'string' || typeof r.changeSeq !== 'number' || !r.next || typeof r.next.usageSeq !== 'number') return null
      return r as ToolfaceCacheObsRow
    } catch {
      return null
    }
  }
  function rewrite(lines: string[]): void {
    const tmp = file + '.tmp'
    writeFileSync(tmp, lines.map((l) => l + '\n').join(''), 'utf8')
    renameSync(tmp, file)
  }
  return {
    file,
    append(row) {
      try {
        const line = JSON.stringify(row)
        mkdirSync(userDataDir, { recursive: true })
        const lines = readLines()
        if (lines.length + 1 > maxRows) rewrite([...lines.slice(-(keepRows - 1)), line])
        else appendFileSync(file, line + '\n', 'utf8')
      } catch (err) {
        // 诊断面：写不进去只报 stderr，绝不影响会话（落链早已完成）
        console.error(`[host] toolface 缓存观测行写入失败：${err instanceof Error ? err.message : String(err)}`)
      }
    },
    list() {
      return readLines().map(parseRow).filter((r): r is ToolfaceCacheObsRow => r !== null)
    },
  }
}
