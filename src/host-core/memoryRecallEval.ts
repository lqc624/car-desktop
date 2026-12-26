/**
 * LX-6（随批 A · LiveX-Wiki 借鉴 §6.3「覆盖 / 定位分离」按 CAR 键面语义改造）· 离线记忆召回路由评测（纯函数面）
 *
 * 治的病（LXD-8）：线上 `recallMemories` 零命中 → 零注入零落链——「这条知识在库里但因为词没对上没召回」
 * 在链上完全无痕；而无 tags / keywords 的条目正文写得再相关也结构性不可召回，会被误诊成「搜不准」。
 *
 * 口径：
 *  - **被测对象 = 内核真实导出的 `recallMemories`**（直接调用拿真值，不重写匹配逻辑——否则测的是测试自己的
 *    假实现）；预算给 `Number.MAX_SAFE_INTEGER` 跳过预算门（专测「匹配对不对」；预算门有内核 S82-10 专测）；
 *  - **匹配算法零改动**（守 D-Z5-2：键面 = `tags ∪ keywords`、≥2 字符、禁分词 / LLM / 估算）——本模块只读调用；
 *    `no-valid-keys` / `keys-not-substring-of-query` 两类失分引导去**补条目的键**，不建议改算法；
 *  - **整数计数为一等事实**（精确、禁估算）；P / R / F1 只在展示层派生，分母为 0 记 null（显示 N/A，不假装 100%）；
 *  - **不进运行时注入管线**：只被 `test/*.spec.ts` 与 `scripts/` 引用——零 Electron、零 Node fs、零链上事件；
 *  - **零 LLM、零随机、零墙钟**：时钟由调用方经 `MemoryStore(dir, { now })` 缝注入；同一份夹具两次跑
 *    `JSON.stringify(report)` 逐字节相等（spec 硬断言）。
 *
 * 位置偏差登记：提案稿写 `src/shared/`，但被测对象须 import 内核包——seam 门禁（N-D2）只许 `src/host-core/`
 * 消费 `@lqc123qwe/car-runtime`，故落在本域（纯函数约束不变：不碰 Electron / fs）。
 */
import { MemoryStore, recallMemories, SessionLog, type MemoryEntry, type MemoryType } from '@lqc123qwe/car-runtime'

export interface MemoryRecallEvalCase {
  /** 用例 id（报告明细回指；同一批评测内须唯一——重复即拒） */
  id: string
  /** 模拟用户某轮原话（直接传给 recallMemories 的 query） */
  query: string
  /** 人工标注「本轮应当召回哪些记忆 id」（允许空数组 = 负例：本轮不该召回任何记忆） */
  gtIds: string[]
}

export type RecallMissReason = 'not-in-store' | 'no-valid-keys' | 'keys-not-substring-of-query'

/** 整数计数（一等事实——F1 不在此层） */
export interface RecallCount {
  cases: number
  tp: number
  fp: number
  fn: number
}

export interface MemoryRecallEvalReport {
  overall: RecallCount
  groups: {
    /** GT 覆盖就绪：全部 gtIds 在库中真实存在、非空、且每条至少有一个 length>=2 的 tag 或 keyword */
    coverable: RecallCount
    /** GT 覆盖缺口：至少一个 gtId 不存在，或存在但没有任何有效召回键（LXD-8 结构性不可召回） */
    uncoverable: RecallCount
    /** 负例组（gtIds 为空）：专看误召（fp） */
    negative: { cases: number; fp: number }
  }
  /** 无有效召回键的记忆条目清单（全库口径、按 id 升序——提示补 tags/keywords，而非建议改算法） */
  missingKeyMemoryIds: string[]
  /** 失分明细（fn：id + 该条目当前声明的 tags/keywords 原值 + query） */
  misses: Array<{ caseId: string; gtId: string; reason: RecallMissReason; query: string; currentKeys: string[] }>
  /** 误召明细（fp：id + recallMemories 返回的 matchedKeys 字面） */
  falseHits: Array<{ caseId: string; memoryId: string; matchedKeys: string[] }>
}

/** 召回键最短长度——镜像内核 recallMemories 的键面过滤（`k.length >= 2`；内核未导出该常量） */
export const MIN_RECALL_KEY_CHARS = 2

/** 有效召回键（= 内核匹配键面：tags ∪ keywords 去重后取 ≥2 字符的字符串） */
export function validRecallKeysOf(entry: Pick<MemoryEntry, 'tags' | 'keywords'>): string[] {
  return [...new Set([...(entry.tags ?? []), ...(entry.keywords ?? [])])].filter(
    (k): k is string => typeof k === 'string' && k.length >= MIN_RECALL_KEY_CHARS,
  )
}

/** 条目当前声明的 tags / keywords 原值（报告明细用——不过滤不去重：短键也如实列出） */
export function declaredKeysOf(entry: Pick<MemoryEntry, 'tags' | 'keywords'>): string[] {
  return [...(entry.tags ?? []), ...(entry.keywords ?? [])].filter((k): k is string => typeof k === 'string')
}

function validateCases(cases: readonly MemoryRecallEvalCase[]): void {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error('CAR-E-LX6-CASE: cases 须为非空数组')
  }
  const seen = new Set<string>()
  cases.forEach((c, i) => {
    const where = `cases[${i}]`
    if (c === null || typeof c !== 'object' || Array.isArray(c)) throw new Error(`CAR-E-LX6-CASE: ${where} 须为对象`)
    onlyKeys(c, ['id', 'query', 'gtIds'], where, 'CAR-E-LX6-CASE')
    if (typeof c.id !== 'string' || !c.id.trim()) throw new Error(`CAR-E-LX6-CASE: ${where}.id 须为非空字符串`)
    if (seen.has(c.id)) throw new Error(`CAR-E-LX6-CASE: 用例 id 重复（${c.id}）`)
    seen.add(c.id)
    if (typeof c.query !== 'string') throw new Error(`CAR-E-LX6-CASE: ${where}（${c.id}）.query 须为字符串`)
    const gtIds: unknown = c.gtIds
    if (!Array.isArray(gtIds) || gtIds.some((g: unknown) => typeof g !== 'string' || !g)) {
      throw new Error(`CAR-E-LX6-CASE: ${where}（${c.id}）.gtIds 须为字符串数组（空数组 = 负例）`)
    }
    if (new Set(gtIds).size !== gtIds.length) throw new Error(`CAR-E-LX6-CASE: ${where}（${c.id}）.gtIds 含重复 id`)
  })
}

/** GT 覆盖就绪 = 每条 gtId 在库、正文非空、且有至少一个有效召回键 */
function gtCoverable(gt: ReadonlySet<string>, byId: ReadonlyMap<string, MemoryEntry>): boolean {
  for (const id of gt) {
    const entry = byId.get(id)
    if (entry === undefined || !entry.text.trim() || validRecallKeysOf(entry).length === 0) return false
  }
  return true
}

function emptyCount(): RecallCount {
  return { cases: 0, tp: 0, fp: 0, fn: 0 }
}

function addInto(into: RecallCount, cases: number, tp: number, fp: number, fn: number): void {
  into.cases += cases
  into.tp += tp
  into.fp += fp
  into.fn += fn
}

/**
 * 评测一组「需求 query × 记忆库」：每条 case 调内核 recallMemories 拿命中集合，与 GT 做精确集合对拍
 * （tp = |hits ∩ gt| / fp = |hits \ gt| / fn = |gt \ hits|），再按 GT 覆盖状态分组、逐条失分定性。
 */
export function evalMemoryRecall(store: MemoryStore, cases: readonly MemoryRecallEvalCase[]): MemoryRecallEvalReport {
  validateCases(cases)
  const entries = store.list()
  const byId = new Map(entries.map((e) => [e.id, e]))
  const missingKeyMemoryIds = entries.filter((e) => validRecallKeysOf(e).length === 0).map((e) => e.id).sort()
  const overall = emptyCount()
  const coverable = emptyCount()
  const uncoverable = emptyCount()
  const negative = { cases: 0, fp: 0 }
  const misses: MemoryRecallEvalReport['misses'] = []
  const falseHits: MemoryRecallEvalReport['falseHits'] = []
  for (const c of cases) {
    const gt = new Set(c.gtIds)
    const hits = recallMemories(store, c.query, { budgetChars: Number.MAX_SAFE_INTEGER }).hits
    const hitIds = new Set(hits.map((h) => h.id))
    const tp = [...gt].filter((id) => hitIds.has(id)).length
    const fp = [...hitIds].filter((id) => !gt.has(id)).length
    const fn = gt.size - tp
    addInto(overall, 1, tp, fp, fn)
    if (gt.size === 0) {
      negative.cases += 1
      negative.fp += fp
    } else {
      addInto(gtCoverable(gt, byId) ? coverable : uncoverable, 1, tp, fp, fn)
    }
    for (const gtId of gt) {
      if (hitIds.has(gtId)) continue
      const entry = byId.get(gtId)
      const reason: RecallMissReason =
        entry === undefined ? 'not-in-store' : validRecallKeysOf(entry).length === 0 ? 'no-valid-keys' : 'keys-not-substring-of-query'
      misses.push({ caseId: c.id, gtId, reason, query: c.query, currentKeys: entry === undefined ? [] : declaredKeysOf(entry) })
    }
    // 误召按 memoryId 升序——不依赖内核命中序（updatedAt 降序），报告只由夹具内容决定
    const fps = hits
      .filter((h) => !gt.has(h.id))
      .map((h) => ({ caseId: c.id, memoryId: h.id, matchedKeys: [...h.matchedKeys] }))
      .sort((a, b) => (a.memoryId < b.memoryId ? -1 : a.memoryId > b.memoryId ? 1 : 0))
    falseHits.push(...fps)
  }
  return { overall, groups: { coverable, uncoverable, negative }, missingKeyMemoryIds, misses, falseHits }
}

/** 展示层派生的精确比值（分母为 0 → null：显示 N/A，不假装 100%） */
export interface RecallPrf {
  precision: number | null
  recall: number | null
  f1: number | null
}

export function prfOf(c: { tp: number; fp: number; fn: number }): RecallPrf {
  return {
    precision: c.tp + c.fp > 0 ? c.tp / (c.tp + c.fp) : null,
    recall: c.tp + c.fn > 0 ? c.tp / (c.tp + c.fn) : null,
    f1: 2 * c.tp + c.fp + c.fn > 0 ? (2 * c.tp) / (2 * c.tp + c.fp + c.fn) : null,
  }
}

/** 夹具声明的回归阈值（防召回退化：coverable 组 F1 低于阈值即 spec / CLI 失败） */
export interface RecallEvalThreshold {
  /** coverable 组 F1 下限（0~1 闭区间）；coverable 组无样例时 F1 为 null = 无法判定 → 按不通过处理（fail-visible） */
  coverableF1: number
  /** 负例组误召（fp）上限；缺席 = 不设门 */
  negativeFpMax?: number
}

export function checkRecallThreshold(report: MemoryRecallEvalReport, threshold: RecallEvalThreshold): { ok: boolean; failures: string[] } {
  const failures: string[] = []
  const f1 = prfOf(report.groups.coverable).f1
  if (f1 === null) failures.push(`coverable 组无可判定样例（F1 = N/A）——无法对照阈值 ${threshold.coverableF1}`)
  else if (f1 < threshold.coverableF1) failures.push(`coverable 组 F1 ${f1.toFixed(4)} < 阈值 ${threshold.coverableF1}`)
  if (threshold.negativeFpMax !== undefined && report.groups.negative.fp > threshold.negativeFpMax) {
    failures.push(`negative 组误召 ${report.groups.negative.fp} > 上限 ${threshold.negativeFpMax}`)
  }
  return { ok: failures.length === 0, failures }
}

const ratio = (n: number | null): string => (n === null ? 'N/A' : n.toFixed(4))

function countLine(label: string, c: RecallCount): string {
  const p = prfOf(c)
  return `${label}: cases=${c.cases} tp=${c.tp} fp=${c.fp} fn=${c.fn} | P=${ratio(p.precision)} R=${ratio(p.recall)} F1=${ratio(p.f1)}`
}

/** 人读报告（CLI 输出；明细里的键与 query 按 JSON 字面排版——空格 / 引号一目了然） */
export function formatRecallEvalReport(report: MemoryRecallEvalReport): string {
  const keys = (ks: string[]): string => ks.map((k) => JSON.stringify(k)).join(', ') || '无'
  return [
    '== CAR 记忆召回路由评测（离线 · 确定性子串匹配 · 零 LLM）==',
    countLine('overall    ', report.overall),
    countLine('coverable  ', report.groups.coverable),
    countLine('uncoverable', report.groups.uncoverable),
    `negative   : cases=${report.groups.negative.cases} fp=${report.groups.negative.fp}（负例专看误召）`,
    `无有效召回键的条目（${report.missingKeyMemoryIds.length}）: ${report.missingKeyMemoryIds.join(', ') || '无'}`,
    `失分明细 misses（${report.misses.length}）`,
    ...report.misses.map(
      (m) => `  - [${m.caseId}] ${m.gtId} ← ${m.reason}（声明键: ${keys(m.currentKeys)}）query=${JSON.stringify(m.query)}`,
    ),
    `误召明细 falseHits（${report.falseHits.length}）`,
    ...report.falseHits.map((f) => `  - [${f.caseId}] ${f.memoryId} ← 命中键 ${keys(f.matchedKeys)}`),
  ].join('\n')
}

/** 夹具里的记忆条目（字段同 MemoryStore.write 入参；可选键缺席 = 落库时不带该键） */
export interface RecallEvalFixtureMemory {
  id: string
  text: string
  tags?: string[]
  keywords?: string[]
  type?: MemoryType
  description?: string
}

export interface MemoryRecallEvalFixture {
  memories: RecallEvalFixtureMemory[]
  cases: MemoryRecallEvalCase[]
  threshold: RecallEvalThreshold
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** 未知键即拒（拼写错误如 threshhold 不得被静默忽略） */
function onlyKeys(obj: object, allowed: readonly string[], where: string, code = 'CAR-E-LX6-FIXTURE'): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw new Error(`${code}: ${where} 含未知键「${k}」（允许：${allowed.join(' / ')}）`)
  }
}

function stringArray(v: unknown, where: string): string[] {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x)) throw new Error(`CAR-E-LX6-FIXTURE: ${where} 须为非空字符串组成的数组`)
  return v
}

/**
 * 夹具 JSON → 类型化对象（fail-visible：结构 / 键名 / 取值域逐项校验；记忆 id 的字符集交给内核 write 入口裁决）。
 * 顶层可带 `version`（=1）与 `note`（标注规则说明——JSON 无注释，规则随数据走）。
 */
export function parseRecallEvalFixture(raw: unknown): MemoryRecallEvalFixture {
  if (!isPlainObject(raw)) throw new Error('CAR-E-LX6-FIXTURE: 夹具须为 JSON 对象')
  onlyKeys(raw, ['version', 'note', 'memories', 'cases', 'threshold'], '顶层')
  if (raw['version'] !== undefined && raw['version'] !== 1) throw new Error('CAR-E-LX6-FIXTURE: version 须为 1')
  if (raw['note'] !== undefined && typeof raw['note'] !== 'string') throw new Error('CAR-E-LX6-FIXTURE: note 须为字符串')
  if (!Array.isArray(raw['memories'])) throw new Error('CAR-E-LX6-FIXTURE: memories 须为数组')
  const memoryIds = new Set<string>()
  const memories = raw['memories'].map((m, i) => {
    const where = `memories[${i}]`
    if (!isPlainObject(m)) throw new Error(`CAR-E-LX6-FIXTURE: ${where} 须为对象`)
    onlyKeys(m, ['id', 'text', 'tags', 'keywords', 'type', 'description'], where)
    if (typeof m['id'] !== 'string' || !m['id']) throw new Error(`CAR-E-LX6-FIXTURE: ${where}.id 须为非空字符串`)
    if (memoryIds.has(m['id'])) throw new Error(`CAR-E-LX6-FIXTURE: 记忆 id 重复（${m['id']}）`)
    memoryIds.add(m['id'])
    if (typeof m['text'] !== 'string' || !m['text'].trim()) throw new Error(`CAR-E-LX6-FIXTURE: ${where}（${m['id']}）.text 须为非空字符串`)
    if (m['type'] !== undefined && !['user', 'feedback', 'project', 'reference'].includes(m['type'] as MemoryType)) {
      throw new Error(`CAR-E-LX6-FIXTURE: ${where}（${m['id']}）.type 非法（${String(m['type'])}）`)
    }
    if (m['description'] !== undefined && (typeof m['description'] !== 'string' || !m['description'])) {
      throw new Error(`CAR-E-LX6-FIXTURE: ${where}（${m['id']}）.description 须为非空字符串`)
    }
    return {
      id: m['id'],
      text: m['text'],
      ...(m['tags'] !== undefined ? { tags: stringArray(m['tags'], `${where}（${m['id']}）.tags`) } : {}),
      ...(m['keywords'] !== undefined ? { keywords: stringArray(m['keywords'], `${where}（${m['id']}）.keywords`) } : {}),
      ...(m['type'] !== undefined ? { type: m['type'] as MemoryType } : {}),
      ...(m['description'] !== undefined ? { description: m['description'] as string } : {}),
    }
  })
  validateCases(raw['cases'] as readonly MemoryRecallEvalCase[])
  const t = raw['threshold']
  if (!isPlainObject(t)) throw new Error('CAR-E-LX6-FIXTURE: threshold 须为对象')
  onlyKeys(t, ['coverableF1', 'negativeFpMax'], 'threshold')
  const coverableF1 = t['coverableF1']
  if (typeof coverableF1 !== 'number' || !Number.isFinite(coverableF1) || coverableF1 < 0 || coverableF1 > 1) {
    throw new Error('CAR-E-LX6-FIXTURE: threshold.coverableF1 须为 0~1 的数值')
  }
  const negativeFpMax = t['negativeFpMax']
  if (negativeFpMax !== undefined && (typeof negativeFpMax !== 'number' || !Number.isInteger(negativeFpMax) || negativeFpMax < 0)) {
    throw new Error('CAR-E-LX6-FIXTURE: threshold.negativeFpMax 须为非负整数')
  }
  return {
    memories,
    cases: raw['cases'] as MemoryRecallEvalCase[],
    threshold: { coverableF1, ...(negativeFpMax !== undefined ? { negativeFpMax } : {}) },
  }
}

/** 夹具库（记忆库 + 承接 memory/write 事件的链） */
export interface RecallEvalStore {
  store: MemoryStore
  log: SessionLog
}

/**
 * 夹具库装配（测试 / CLI 共用——内核对象只在本域构造，脚本侧不直接消费 seam）：
 * 目录由调用方给（临时目录）；时钟 = 单调递增（每写一条 +1s——消除同毫秒 updatedAt 排序竞态）；
 * 链为内存链（不挂落盘 sink——memory/write 事件只进内存，不追加到任何会话链文件）。
 */
export function openRecallEvalStore(dir: string, startTs = 1_700_000_000_000): RecallEvalStore {
  let clock = startTs
  return { store: new MemoryStore(dir, { now: () => (clock += 1000) }), log: new SessionLog('lx6-recall-eval') }
}

/** 把夹具记忆写入库（逐条走 MemoryStore.write——落 memory/write 事件到传入的内存链 + 原子写文件） */
export function buildRecallEvalStore(store: MemoryStore, log: SessionLog, memories: readonly RecallEvalFixtureMemory[]): void {
  for (const m of memories) {
    store.write(log, {
      id: m.id,
      text: m.text,
      ...(m.tags !== undefined ? { tags: m.tags } : {}),
      ...(m.keywords !== undefined ? { keywords: m.keywords } : {}),
      ...(m.type !== undefined ? { type: m.type } : {}),
      ...(m.description !== undefined ? { description: m.description } : {}),
    })
  }
}
