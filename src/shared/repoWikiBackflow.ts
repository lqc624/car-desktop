/**
 * v0.19 C1 · RW-2 知识回流文本装配（纯函数面，零 Electron 零 Node——渲染层/宿主共用）
 *
 * 口径（D-46 修订版红线——「有据可查的选择性注入」）：
 *  - **固定摘要 + 显式引用，非召回式注入**：不建索引、不做相关性筛选——总览页 = 固定定长
 *    注入（开关缺省关）；页面引用 = 用户显式 @动作，零自动召回；
 *  - 注入事实每次落链（meta.injection='repo-wiki' / 'wiki-page'——沿 WB-2L 个性化注入先例，
 *    EventKind 零新增）；sha256 provenance 落 meta（LF-1 回执自含同族——审计可回查注入版本）；
 *  - 总览注入 = 00 总览页正文定长预算头截断（超限为防御面非常态）；页面引用 = 单页上限
 *    头截断 + 截断标记（fail-visible 语义：truncated 落 meta，禁静默截断）；
 *  - 装配确定性 = chainNeedsConstantInjection 三判据同源（文本变 → 下一 turn 重注入）。
 */

/** D-V19-3：总览注入预算（00 总览页生成态远小于此——截断为防御面非常态） */
export const REPO_WIKI_OVERVIEW_BUDGET = 4000

/** D-V19-4：@页面引用单页注入上限（页生成态 ≤24k——引用面取头窗，全文经页面视图人读） */
export const REPO_WIKI_PAGE_REF_CAP = 12000

export const TRUNCATION_MARKER = '\n\n……〔截断〕'

/**
 * LX-4（随批 B · Q-LX4「直接生效不加子开关」）：注入面知识状态头输入（纯数据——零 I/O 零墙钟）。
 * 全部为离散稳定值：绝无 Date.now() 或 mtime 原始毫秒（同状态两次装配逐字节相等——chainNeedsConstantInjection 命脉）。
 */
export interface KnowledgeTrustInput {
  pageId: string
  /** 页正文 sha256 前 8 位（修订标识——同一正文两次装配结果相同） */
  pageRev: string
  /** 基线描述：git 短 sha（8 位）或 '非git基线'（无 baseline 时省略该段，兼容旧产物） */
  baselineLabel?: string
  /** 基线 git HEAD 完整 sha（meta.baselineGitHead 审计用；非 git / 无基线 = 缺席） */
  baselineGitHead?: string
  /** 本页受影响来源文件数：number = 精确页级计数（有 files 且 staleDetail 可用时）；null = 未定位到页级（旧 manifest） */
  stalePageCount: number | null
  /** 该页是否命中全册 HEAD 前移但未映射等不确定态：true = 仓库基线已前移（保守提示） */
  repoHeadMoved: boolean
  /** 最近一次针对当前 pageSha256 的有效核验记录（链上 repo-wiki/verify 或 manifest 持久核验且 sha 匹配） */
  verified?: { by: string; at: string }
}

/** LX-4：信任级（meta.trustTier 同值域——'human-reviewed' 仅当核验绑定当前页正文 sha256） */
export type KnowledgeTrustTier = 'unverified' | 'human-reviewed'

/** LX-4：使用纪律行（固定——三行状态头第 3 行；knowledge_read 模板同句） */
export const KNOWLEDGE_USAGE_DISCIPLINE =
  '> 使用纪律：本页是导航参考非当前事实——修改代码前须用 fs_read 核对当前实现；来源不可达时不推断「无影响」'

/** LX-4：信任级纯函数——有核验记录 = human-reviewed，否则 unverified（sha 不符由装配层判失效，不在此函数） */
export function trustTierOf(i: KnowledgeTrustInput): KnowledgeTrustTier {
  return i.verified ? 'human-reviewed' : 'unverified'
}

/**
 * LX-4：确定性状态头纯函数（零 I/O 零墙钟）。固定 3 行：
 *  1. 知识状态（机器生成·未人工核验 / 人工已核验（by@at，针对当前页修订））｜ 页修订:<sha8> ｜ 基线:<label>
 *  2. 新鲜度（确定性分支，顺序写死：无基线 → 未知；未定位+HEAD 前移 → 仓库基线已前移；未定位 → 未定位到页级来源；
 *     滞后 n>0 → 滞后（本页 n 个来源文件已变更，未经重新核验）；否则 → 与基线一致）
 *  3. 使用纪律（固定）
 * 返回文本不含尾随空行——由装配函数在头与正文之间补 `\n\n`。
 */
export function buildKnowledgeProvenanceHeader(i: KnowledgeTrustInput): string {
  const status = i.verified ? `人工已核验（${i.verified.by}@${i.verified.at}，针对当前页修订）` : '机器生成·未人工核验'
  const line1 = `> 知识状态：${status} ｜ 页修订:${i.pageRev}${i.baselineLabel ? ` ｜ 基线:${i.baselineLabel}` : ''}`
  let freshness: string
  if (i.baselineLabel === undefined) {
    // 无基线（旧 manifest）：先判——即便 repoHeadMoved 也不得出现「与基线一致」/「前移」字样
    freshness = '未知（本页生成时未记录基线）'
  } else if (i.stalePageCount === null) {
    freshness = i.repoHeadMoved ? '仓库基线已前移（未定位到页级变更）' : '未定位到页级来源（无来源清单或尚未完成比对）'
  } else if (i.stalePageCount > 0) {
    freshness = `滞后（本页 ${i.stalePageCount} 个来源文件已变更，未经重新核验）`
  } else {
    freshness = '与基线一致（本页来源未见变更）'
  }
  return `${line1}\n> 新鲜度：${freshness}\n${KNOWLEDGE_USAGE_DISCIPLINE}`
}

/** 注入态（宿主装配产出——session-handle 落链消费；null = 未启用/页面缺失 = 零注入） */
export interface RepoWikiBackflowState {
  wsId: string
  pageId: '00'
  /** 注入文本（含装配头——确定性渲染，chainNeedsConstantInjection 对账键） */
  text: string
  /** 注入文本 sha256（回执自含——审计可回查注入版本） */
  pageSha256: string
  bytes: number
  truncated: boolean
  /** LX-4：状态头输入（session-handle 汇总注入 meta：baselineGitHead / stalePageCount / trustTier；缺省 = 无头旧形态） */
  trust?: KnowledgeTrustInput
}

export interface WikiPageContent {
  pageId: string
  title: string
  md: string
  /** LX-4：页面引用所需的状态头输入（缺省 = 无头旧形态——旧测试 / 最小构造零漂移） */
  trust?: KnowledgeTrustInput
}

/** 头截断：超预算 = 头窗 + 截断标记（truncated 显性落 meta） */
export function truncateHead(text: string, budget: number): { text: string; truncated: boolean } {
  if (text.length <= budget) return { text, truncated: false }
  return { text: text.slice(0, budget) + TRUNCATION_MARKER, truncated: true }
}

/**
 * 00 总览页注入装配（总览头 + 定长预算——固定摘要形态）。
 * LX-4：trust 在场才插状态头（标题后、正文前）；**状态头不参与截断**（先拼头再只对正文 truncateHead）；
 * trust 缺席 = 文本与 0.35.0 逐字节一致。
 */
export function buildOverviewInjectionText(md: string, budget = REPO_WIKI_OVERVIEW_BUDGET, trust?: KnowledgeTrustInput): { text: string; truncated: boolean } {
  const body = md.trim()
  const head = '## RepoWiki · 00 项目总览（知识回流 · 固定摘要）'
  const t = truncateHead(body, budget)
  const provenance = trust ? `${buildKnowledgeProvenanceHeader(trust)}\n\n` : ''
  return { text: `${head}\n\n${provenance}${t.text}`, truncated: t.truncated }
}

/** @页面引用注入装配（页面头 + 单页上限——显式引用形态；LX-4 同款：状态头插标题后、独立于正文截断） */
export function assembleWikiPageRefText(page: WikiPageContent, cap = REPO_WIKI_PAGE_REF_CAP): { text: string; truncated: boolean } {
  const t = truncateHead(page.md.trim(), cap)
  const provenance = page.trust ? `${buildKnowledgeProvenanceHeader(page.trust)}\n\n` : ''
  return { text: `## ${page.title}（RepoWiki 页面 ${page.pageId}）\n\n${provenance}${t.text}`, truncated: t.truncated }
}
