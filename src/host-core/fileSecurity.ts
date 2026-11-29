/**
 * S3-S2 · 文件安全规则引擎（桌面端文件安全设计 §5/§6 定稿；纯函数面，零 Electron）
 *
 * 口径：
 *  - 授权对象 = 「路径 × 动作」；动作三轴 read/write/delete ↔ 工具 fs_read/fs_write/fs_delete；
 *  - 判定顺序 = **规则面 > 会话 grant 面 > 人审门**（session-handle authorize 编排；本引擎只做
 *    规则面判定与 fallback 分类）；
 *  - 匹配语义 = 首条命中停止；**先 resolve/realpath 后匹配**——`..` 穿越 / 符号链接 / 大小写 /
 *    正反斜杠 / 8.3 短名均按真实路径判定，拒绝规则不可被路径花招绕过（§6.3 验收面）；
 *  - 变量白名单 = %USERPROFILE% / %WORKSPACE% / %APPDATA%——白名单外变量 = 规则不生效（inert）
 *    + warnings 显性告警（fail-visible 纪律，禁静默失效）；
 *  - 未命中 fallback = 现有安全策略：工作区内 → 人审门（fallback-inside）；工作区外 → 硬拒
 *    （fallback-outside）——默认预设下「未命中」即 S2 行为，向后兼容；
 *  - 预设排序纪律（R-FS-7）：**具体 → 宽泛**——.car/userData 拒绝×3 在 %WORKSPACE%\ 之前，
 *    否则被子树前缀遮蔽（首条命中语义下的遮蔽教训，测试实证）。
 */
import { realpathSync } from 'node:fs'
import path from 'node:path'

export type FileAction = 'read' | 'write' | 'delete'
export type FileTier = 'allow' | 'ask' | 'deny'

export interface FileRule {
  id: string
  /** 规则路径：白名单变量或物化绝对路径；带尾分隔符 = 目录规则（含子树），不带 = 精确文件规则 */
  path: string
  read: FileTier
  write: FileTier
  delete: FileTier
  preset?: boolean
}

/**
 * 网络规则（S4 网络轴——安全中心设计 §3）：pattern 两形态——
 * ①域名（`example.com` 精确/子域，`*.example.com` 仅子域）；②URL 前缀（`https://api.example.com/v1`）。
 * 消费面 = 远程 MCP 工具调用（server url 判定）；首条命中，未命中 = ask（现行策略：MCP 工具全过人审）。
 */
export interface NetworkRule {
  id: string
  pattern: string
  tier: FileTier
}

export interface FileSecuritySettings {
  version: 2
  updatedAt: number
  rules: FileRule[]
  networkRules: NetworkRule[]
}

export const FILE_TIERS: readonly FileTier[] = ['allow', 'ask', 'deny']
export const FILE_VAR_WHITELIST = ['USERPROFILE', 'WORKSPACE', 'APPDATA'] as const
export const FILE_RULE_MAX = 100

export type DecisionTier = 'allow' | 'ask' | 'deny' | 'fallback-inside' | 'fallback-outside'

export interface RuleDecision {
  tier: DecisionTier
  /** 命中的规则；fallback 两分支为 null */
  rule: FileRule | null
  /** 规范化后的目标路径（匹配与审计 resource 用同一形态） */
  target: string
  /** 规则面告警（未知变量等——设置页展示口径，不阻断匹配其余规则） */
  warnings: string[]
}

// ── 出厂预设（重置为默认的目标态；Q-FS-1/2/3 拍板：全询问收紧 + CAR 特有进首批） ──

export function factoryFileSecuritySettings(userDataDir: string): FileSecuritySettings {
  const ask3 = { read: 'ask', write: 'ask', delete: 'ask' } as const
  const deny3 = { read: 'deny', write: 'deny', delete: 'deny' } as const
  const rules: FileRule[] = [
    // 具体在前（R-FS-7）：审计链与 userData 不可被 agent 触碰——审计红线 + 安全闭环（备份区在 userData 内）
    { id: 'preset-car-data', path: userDataDir, ...deny3, preset: true },
    { id: 'preset-workspace-car', path: '%WORKSPACE%\\.car\\', ...deny3, preset: true },
    { id: 'preset-ssh', path: '%USERPROFILE%\\.ssh\\', ...ask3, preset: true },
    { id: 'preset-aws', path: '%USERPROFILE%\\.aws\\', ...ask3, preset: true },
    { id: 'preset-gcp', path: '%USERPROFILE%\\.gcp\\', ...ask3, preset: true },
    { id: 'preset-gnupg', path: '%USERPROFILE%\\.gnupg\\', ...ask3, preset: true },
    { id: 'preset-gpg', path: '%USERPROFILE%\\.gpg\\', ...ask3, preset: true },
    // 最宽泛收尾：工作区内读无妨、写删要问
    { id: 'preset-workspace', path: '%WORKSPACE%\\', read: 'allow', write: 'ask', delete: 'ask', preset: true },
  ]
  return { version: 2, updatedAt: Date.now(), rules, networkRules: [] }
}

/** 设置面校验（fileSecurity:set 入口；违规 fail-visible，非法项拒绝而非静默修正）。v1 载入向后兼容（networkRules 迁移为空） */
export function validateFileSecuritySettings(input: unknown): FileSecuritySettings {
  const p = (input ?? {}) as Record<string, unknown>
  if (p['version'] !== 1 && p['version'] !== 2) throw new Error('CAR-E-DESKTOP: fileSecurity.set version 必须为 1|2')
  const rawRules = p['rules']
  if (!Array.isArray(rawRules)) throw new Error('CAR-E-DESKTOP: fileSecurity.set 缺少 rules（数组）')
  if (rawRules.length > FILE_RULE_MAX) throw new Error(`CAR-E-DESKTOP: 规则数超上限（${FILE_RULE_MAX}）`)
  const rules: FileRule[] = rawRules.map((r, i) => {
    const o = (r ?? {}) as Record<string, unknown>
    const id = typeof o['id'] === 'string' && o['id'].trim() ? o['id'].trim() : `r-${i + 1}`
    if (typeof o['path'] !== 'string' || o['path'].trim().length === 0) {
      throw new Error(`CAR-E-DESKTOP: 规则 #${i + 1} 缺少 path（非空 string）`)
    }
    if (o['path'].length > 512) throw new Error(`CAR-E-DESKTOP: 规则 #${i + 1} path 超长（>512）`)
    const tier = (k: string): FileTier => {
      const v = o[k]
      if (typeof v !== 'string' || !FILE_TIERS.includes(v as FileTier)) {
        throw new Error(`CAR-E-DESKTOP: 规则 #${i + 1}（${id}）${k} 档位非法（${String(v)}）——仅 allow/ask/deny`)
      }
      return v as FileTier
    }
    const rule: FileRule = { id, path: o['path'], read: tier('read'), write: tier('write'), delete: tier('delete') }
    if (o['preset'] === true) rule.preset = true
    return rule
  })
  const rawNet = p['networkRules']
  const networkRules: NetworkRule[] = (rawRules === undefined && rawNet === undefined && p['version'] === 1 ? [] : Array.isArray(rawNet) ? rawNet : [])
    .map((r, i) => {
      const o = (r ?? {}) as Record<string, unknown>
      const id = typeof o['id'] === 'string' && o['id'].trim() ? o['id'].trim() : `net-${i + 1}`
      const pattern = o['pattern']
      if (typeof pattern !== 'string' || pattern.trim().length === 0 || pattern.length > 512) {
        throw new Error(`CAR-E-DESKTOP: 网络规则 #${i + 1} pattern 非法（域名 / *.域名 / http(s) 前缀）`)
      }
      const tier = o['tier']
      if (typeof tier !== 'string' || !FILE_TIERS.includes(tier as FileTier)) {
        throw new Error(`CAR-E-DESKTOP: 网络规则 #${i + 1}（${id}）tier 非法——仅 allow/ask/deny`)
      }
      return { id, pattern, tier: tier as FileTier }
    })
  return { version: 2, updatedAt: typeof p['updatedAt'] === 'number' ? p['updatedAt'] : Date.now(), rules, networkRules }
}

// ── 规范化管线（§6.1：变量展开 → resolve → realpath 最近存在祖先 → 大小写折叠/分隔符统一 → 段解析） ──

export interface FileSecurityEnv {
  /** %USERPROFILE% 展开值；null = 该变量规则全部 inert */
  userProfile: string | null
  /** %WORKSPACE% 展开值（每会话工作区根，decide 时注入） */
  workspace: string
  /** %APPDATA% 展开值；null = inert */
  appData: string | null
}

function expandVars(rulePath: string, env: FileSecurityEnv): { expanded: string; unknown: string[] } {
  const unknown: string[] = []
  const expanded = rulePath.replace(/%([^%]+)%/g, (m, name: string) => {
    const key = String(name).toUpperCase()
    if (key === 'USERPROFILE') return env.userProfile ?? `\u0000${m}`
    if (key === 'WORKSPACE') return env.workspace
    if (key === 'APPDATA') return env.appData ?? `\u0000${m}`
    unknown.push(m)
    return `\u0000${m}`
  })
  return { expanded, unknown }
}

/**
 * 真实路径解析：目标自身存在 → realpath；否则最近存在祖先 realpath + 余段词法拼接
 * （写入场景目标不存在；symlink/8.3 由 GetFinalPathNameByHandle 语义展开）。
 */
function realpathNearest(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    const parent = path.dirname(p)
    if (parent === p) return p // 到达根仍不存在——词法原样
    const real = realpathNearest(parent)
    const rest = p.slice(parent.length)
    return real.endsWith(path.sep) ? real + rest.slice(1) : real + rest
  }
}

/** 目标路径规范化：resolve（相对锚工作区根，含 ./.. 段解析）→ realpath 最近祖先 → 小写折叠（win32）→ '/' 统一 */
function canonicalTarget(raw: string, workspaceRoot: string): string {
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspaceRoot, raw)
  let real: string
  try {
    real = realpathNearest(abs)
  } catch {
    real = abs
  }
  let out = real.replace(/\\/g, '/')
  // L-6（安全复核 2026-11-29 低危）：darwin 默认 APFS 大小写不敏感——折叠与 win32 同口径
  // （deny 规则不可借大小写花招绕过；darwin 大小写敏感 FS 实例 = 收紧方向误伤可接受）
  if (process.platform === 'win32' || process.platform === 'darwin') out = out.toLowerCase()
  return out.replace(/\/+$/, '') || '/'
}

/** 规则路径规范化：变量展开 → resolve → realpath（存在才展开，目录不存在时词法即可）→ 与目标同构 */
function canonicalRulePath(rulePath: string, env: FileSecurityEnv): { canonical: string; isDir: boolean; unknown: string[] } {
  const { expanded, unknown } = expandVars(rulePath, env)
  if (unknown.length) return { canonical: '\u0000inert', isDir: false, unknown }
  const unified = expanded.replace(/\//g, '\\')
  const isDir = /\\$/.test(unified) // 尾分隔符语义在分隔符统一之后判定（§6.1 第 4→5 步）
  let canonical: string
  try {
    canonical = realpathNearest(path.resolve(expanded))
  } catch {
    canonical = path.resolve(expanded)
  }
  canonical = canonical.replace(/\\/g, '/')
  // L-6：darwin 默认大小写不敏感 FS——规则路径折叠与目标同口径
  if (process.platform === 'win32' || process.platform === 'darwin') canonical = canonical.toLowerCase()
  return { canonical: canonical.replace(/\/+$/, '') || '/', isDir, unknown }
}

function firstMatch(rules: readonly FileRule[], target: string, env: FileSecurityEnv): { rule: FileRule | null; warnings: string[] } {
  const warnings: string[] = []
  for (const rule of rules) {
    const { canonical, isDir, unknown } = canonicalRulePath(rule.path, env)
    if (unknown.length) {
      warnings.push(`规则 ${rule.id} 含白名单外变量 ${unknown.join(' ')}——不生效（白名单：${FILE_VAR_WHITELIST.join('/')}）`)
      continue
    }
    const hit = isDir ? target === canonical || target.startsWith(canonical + '/') : target === canonical
    if (hit) return { rule, warnings }
  }
  return { rule: null, warnings }
}

// ── 引擎（store 闭包；规则缓存键 = settings 序列化——set/reset 后自动失效） ──

export interface FileSecurityStoreLike {
  get(): FileSecuritySettings
}

export interface FileSecurityEngine {
  /** 规则面判定（authorize 编排入口；纯计算幂等——authorize 与 run 兜底可各自重算） */
  decide(action: FileAction, rawPath: unknown, workspaceRoot: string): RuleDecision
  /** 执行面硬校验兜底（R-FS-3）：deny 规则命中 / 未命中-工作区外两种硬拒 → 错误消息；否则 null */
  hardReject(action: FileAction, rawPath: unknown, workspaceRoot: string): string | null
  /** 网络轴判定（S4：远程 MCP 工具调用——server url 判定）；null = 未命中（fallback ask） */
  decideNetwork(url: string): { tier: FileTier; rule: NetworkRule } | null
  settings(): FileSecuritySettings
}

export function createFileSecurityEngine(store: FileSecurityStoreLike): FileSecurityEngine {
  let cacheKey = ''
  let cachedRules: readonly FileRule[] = []
  let cachedNetwork: readonly NetworkRule[] = []
  const settingsNow = (): FileSecuritySettings => {
    const s = store.get()
    const key = JSON.stringify(s.rules) + '|' + JSON.stringify(s.networkRules)
    if (key !== cacheKey) {
      cacheKey = key
      cachedRules = s.rules
      cachedNetwork = s.networkRules
    }
    return s
  }
  const rulesNow = (): readonly FileRule[] => (settingsNow(), cachedRules)
  const decide = (action: FileAction, rawPath: unknown, workspaceRoot: string): RuleDecision => {
    const warnings: string[] = []
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
      return { tier: 'deny', rule: null, target: '', warnings: [`缺少 path（string）——${action} 调用参数不合法`] }
    }
    const workspace = canonicalTarget(workspaceRoot, workspaceRoot)
    const target = canonicalTarget(rawPath, workspaceRoot)
    const env: FileSecurityEnv = {
      userProfile: process.env['USERPROFILE'] ?? null,
      workspace,
      appData: process.env['APPDATA'] ?? null,
    }
    const hit = firstMatch(rulesNow(), target, env)
    warnings.push(...hit.warnings)
    if (hit.rule) {
      return { tier: hit.rule[action], rule: hit.rule, target, warnings }
    }
    const inside = target === workspace || target.startsWith(workspace + '/')
    return { tier: inside ? 'fallback-inside' : 'fallback-outside', rule: null, target, warnings }
  }
  return {
    decide,
    hardReject(action, rawPath, workspaceRoot) {
      const d = decide(action, rawPath, workspaceRoot)
      if (d.tier === 'deny' && d.rule) {
        return `CAR-E-DESKTOP: fs_${action} 被文件规则拒绝（${d.rule.id}: ${d.rule.path}）——执行面硬校验兜底`
      }
      if (d.tier === 'fallback-outside') {
        return `CAR-E-DESKTOP: fs_${action} 目标越界（${String(rawPath)}）——未命中规则且位于工作区外`
      }
      return null
    },
    decideNetwork(url) {
      settingsNow()
      // 目标规范化：host + 完整 url 小写、去尾分隔符（与规则同构后匹配）
      let host = ''
      let full = ''
      try {
        const u = new URL(url)
        host = u.hostname.toLowerCase()
        full = (u.origin + u.pathname).replace(/\/+$/, '').toLowerCase()
      } catch {
        return null // 非 URL（如 stdio server）——网络轴不适用
      }
      for (const rule of cachedNetwork) {
        const p = rule.pattern.trim().toLowerCase()
        let hit = false
        if (/^https?:\/\//.test(p)) {
          hit = full.startsWith(p.replace(/\/+$/, ''))
        } else if (p.startsWith('*.')) {
          const suffix = p.slice(1) // '.example.com'
          hit = host.endsWith(suffix)
        } else {
          hit = host === p || host.endsWith('.' + p)
        }
        if (hit) return { tier: rule.tier, rule }
      }
      return null
    },
    settings: () => store.get(),
  }
}

// ── M-7（安全复核 2026-11-29 P0）：preset 红线保护（「不可删、只能收紧」；commandSecurity 同构） ──

const FILE_TIER_RANK: Record<FileTier, number> = { allow: 0, ask: 1, deny: 2 }

/**
 * preset 保护合并（store.set 消费面；factoryPresets = 出厂 preset 规则，工厂序）：
 *  - 锚定：出厂 preset id 的 path 必须恒等，三轴 tier 只允许收紧（allow<ask<deny）——放宽/
 *    改路径 = fail-visible 抛错（禁静默修正；flag-independent——payload 漏 preset 标记同受保护）；
 *  - deny 红线（出厂含 deny 轴的 preset——preset-car-data / preset-workspace-car）恒前置整块
 *    输出，不可被任何 payload 规则遮蔽（首中即停语义下「前置 allow 规则抹掉 .car deny」攻击面收口；
 *    R-FS-7 具体在前序不变）；ask preset 缺席 = 工厂版尾部恢复——用户规则保留既有「前置遮蔽」
 *    语义（file-security.spec 自定义规则场景不翻转）；
 *  - 非出厂 id 声明 preset:true = 抛错（preset 标记不可伪造）。
 */
export function enforceProtectedFilePresets(rules: FileRule[], factoryPresets: readonly FileRule[]): FileRule[] {
  const byId = new Map(factoryPresets.map((r) => [r.id, r] as const))
  for (const r of rules) {
    const f = byId.get(r.id)
    if (!f) {
      if (r.preset === true) throw new Error(`CAR-E-DESKTOP: preset 标记不可伪造（${r.id} 非出厂预设）`)
      continue
    }
    if (r.path !== f.path) {
      throw new Error(`CAR-E-DESKTOP: preset 规则锚定校验失败（${r.id}——path 不可改，只能收紧 tier）`)
    }
    for (const axis of ['read', 'write', 'delete'] as const) {
      if (FILE_TIER_RANK[r[axis]] < FILE_TIER_RANK[f[axis]]) {
        throw new Error(`CAR-E-DESKTOP: preset 规则放宽被拒（${r.id} ${axis}——${f[axis]} → ${r[axis]}，只能收紧）`)
      }
    }
  }
  const isRedLine = (f: FileRule): boolean => f.read === 'deny' || f.write === 'deny' || f.delete === 'deny'
  const redLineIds = new Set(factoryPresets.filter(isRedLine).map((r) => r.id))
  const redLineBlock = factoryPresets.filter(isRedLine).map((f) => rules.find((r) => r.id === f.id) ?? f)
  const rest = rules.filter((r) => !redLineIds.has(r.id))
  const restored = factoryPresets.filter((r) => !isRedLine(r) && !rules.some((r2) => r2.id === r.id))
  return [...redLineBlock, ...rest, ...restored]
}
