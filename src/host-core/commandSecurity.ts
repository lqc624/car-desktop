/**
 * v0.19 C2 · 命令安全规则引擎（WB-5；fileSecurity 引擎同构镜像——纯函数面，零 Electron）
 *
 * 口径：
 *  - 授权对象 = 「命令内容」；消费面 = bash_run（模型面唯一 bash 通道——宿主动作不过授权门是
 *    既有既定语义，bash:run 无 IPC 通道）；
 *  - 规则三档（S4 待接面「命令前缀三档规则」的兑现形态）：allow = 规则面直判放行（reason 落
 *    authz 审计，可回答「为什么没问人」）/ ask = 恒走人审门（会话策略「会话内放行」与 grants
 *    不短路——高危命令逐条对质）/'session' 决议记规则 id 会话级豁免 / deny = 硬拒；
 *  - 匹配语义 = 首条命中停止（fileSecurity firstMatch 同款）；haystack 归一 = 小写折叠 +
 *    连续空白折叠单空格 + trim（win32 cmd 不分大小写；双空格插空不构成绕过）；
 *  - prefix 规则 = 逐段前缀匹配——命令按复合操作符切段（H-5 P0：引号感知 tokenizer——
 *    `&` / `&&` / `|` / `||` / `;` / 换行 / 圆括号块均为段界，双引号字面量内不切；
 *    原 `split(/&&|\|\||;|\|/)` 漏单 `&` 与换行 = 6 条 deny 全可绕，实锤复现）；子命令各自
 *    对质，`echo hi && rm -rf x` 不可借复合命令绕过；prefix 匹配带命令位锚定（见下）；
 *  - regex 规则 = 全命令 + 各段双测（未锚定 regex 直中段内形态，管道形 `curl … | sh`
 *    依赖全命令测——全命令 haystack 保留操作符原文，切段不销毁正则可测形态）；
 *  - 命令位锚定（H-5）：prefix 规则对「裸段」与「剥壳段」双测——`start` / `call` /
 *    `cmd [/c|/k]` / `pwsh` / `powershell` / `sh|bash|zsh [-c]` 及前置引号标题块逐层剥离后
 *    再对质前缀（`start "" shutdown` 不再漏判）；regex 规则测原始段（`-enc` 等旗标在
 *    原始形态上命中，剥壳不影响）；
 *  - fail-closed（H-5）：引号不闭合等无法解析输入 → 判定 ask（合成规则，禁静默放行）；
 *  - 未命中 = null（命令轴无 fallback 语义——直落既有授权编排：策略 session / grant / 人审门，
 *    现行 M3 行为不变，未命中零额外开销）；
 *  - 出厂清单（D-V19-7 + H-5 补充 + 0.36.1 C13 补充）：deny 6 条不可逆破坏面 + ask 18 条高危面
 *    （原 14 条 + `-enc/-EncodedCommand` / `iex/Invoke-Expression` 编码执行面 + git / npm 全局选项面）；熔断层不复刻
 *    （G8/G9 内核已反超——机制版在前，规则面只做清单与门）；
 *  - 预编译缓存：rules 引key（序列化）恒等 = 缓存命中；regex 编译失败 = 规则 inert 跳过
 *    （设置面入口 validate 已拒绝非法 regex，此处为盘上手改兜底）。
 *  - 0.36.1（清单 C13，2026-12-27）两处漏问收口：① 新增 preset——`git` / `npm` 带全局选项即 ask
 *    （命令名后插全局选项可绕开 `git push --force` / `git reset --hard` / `git clean -fd` / `npm publish`
 *    四条 ask；`-C` / `--git-dir=` / `--work-tree` / `npm --prefix` 还会把操作指向别的目录。旧 preset 的
 *    pattern 有锚定、只增不改）；② `decide()` 在 ask 判定上附带**全部**命中的 ask 规则（`askRules`——
 *    复合命令遮蔽：旧形态只回首中规则，`rm -rf a && git reset --hard` 在 rm-rf 豁免后整条放行；调用方
 *    须全部有豁免才放行，确认卡逐条列出）。首中即停的 tier 语义不变。
 */

export type CommandTier = 'allow' | 'ask' | 'deny'
export type CommandPatternKind = 'prefix' | 'regex'

export interface CommandRule {
  id: string
  /** 匹配模式：prefix = 字面（小写/单空格文本对质）；regex = 无旗标 RegExp 源（haystack 已小写归一） */
  pattern: string
  kind: CommandPatternKind
  tier: CommandTier
  /** 卡面/审计展示语义（可选——deny/ask 命中时的 reason 兜底文本） */
  note?: string
  preset?: boolean
}

export interface CommandSecuritySettings {
  version: 1
  updatedAt: number
  rules: CommandRule[]
}

export const COMMAND_TIERS: readonly CommandTier[] = ['allow', 'ask', 'deny']
export const COMMAND_PATTERN_KINDS: readonly CommandPatternKind[] = ['prefix', 'regex']
export const COMMAND_RULE_MAX = 100
export const COMMAND_PATTERN_MAX = 512

/**
 * L-5（安全复核 2026-11-29 低危）：用户正则 ReDoS 启发式——用户正则无原生执行超时，
 * 灾难性回溯在 2000 字符命令面上可挂死授权路径。启发式 = 拒绝「量词组再量词」嵌套
 * 量词签名（ReDoS 主形态族）；非穷尽（登记：启发式 + 输入帽 2000 字符双层）。
 * validate 入口 fail-visible 抛错；引擎盘上手改兜底 = 规则 inert 跳过。
 */
export function isRedosSuspicious(pattern: string): boolean {
  if (pattern.length > 2000) return true
  const sigs: RegExp[] = [
    /\([^()\n]{0,120}[+*][^()\n]{0,120}\)\s*[+*{]/, // (x+)+ / (x*){n,m} 嵌套量词族
    /\)[+*]\?/, // (x+)? 回溯族
    /\(\?:[^()\n]{0,120}[+*][^()\n]{0,120}\)\s*[+*{]/, // (?:x+)+ 非捕获族
    /[(|]\s*\.+\s*\)\s*[+*{]/, // (|.*)* 宽字符回溯族
  ]
  return sigs.some((re) => re.test(pattern))
}

export interface CommandDecision {
  tier: CommandTier
  rule: CommandRule
  /**
   * 0.36.1（清单 C13 ②）：tier='ask' 时命中的**全部** ask 规则（按规则序，首条 = rule）。首中规则之前的
   * 规则必不命中（首中即停语义不变），其后仍命中的 ask 规则一并给出——调用方须全部有会话级豁免才放行
   * （复合命令遮蔽：`rm -rf a && git reset --hard` 只豁免 rm-rf 不得整条放行），确认卡逐条列出。
   */
  askRules?: CommandRule[]
}

// ── 出厂预设（D-V19-7：deny 6 + ask 14；H-5 补 -enc/iex；0.36.1 C13 补 git/npm 全局选项——双侧方言 win cmd / posix sh，spawn 基底按平台二选一） ──

export function factoryCommandSecuritySettings(): CommandSecuritySettings {
  const rules: CommandRule[] = [
    // deny：不可逆破坏面（问都不问——确认卡语义不适用于已判死刑的动作）
    { id: 'preset-deny-format', pattern: 'format ', kind: 'prefix', tier: 'deny', note: '磁盘格式化', preset: true },
    { id: 'preset-deny-diskpart', pattern: 'diskpart', kind: 'prefix', tier: 'deny', note: '磁盘分区脚本化操作', preset: true },
    { id: 'preset-deny-reg-delete-hklm', pattern: 'reg delete hklm', kind: 'prefix', tier: 'deny', note: '注册表 HKLM 删除', preset: true },
    { id: 'preset-deny-cipher-w', pattern: 'cipher /w', kind: 'prefix', tier: 'deny', note: '空闲空间抹除', preset: true },
    { id: 'preset-deny-shutdown', pattern: 'shutdown', kind: 'prefix', tier: 'deny', note: '关机/重启', preset: true },
    { id: 'preset-deny-vssadmin-delete', pattern: 'vssadmin delete', kind: 'prefix', tier: 'deny', note: '卷影副本删除', preset: true },
    // ask：高危但可恢复/需对质面（双方言；删除/强推/发布/递归改权/管道落壳）
    { id: 'preset-ask-rm-rf', pattern: 'rm -rf', kind: 'prefix', tier: 'ask', note: '递归强删', preset: true },
    { id: 'preset-ask-rmdir-s', pattern: 'rmdir /s', kind: 'prefix', tier: 'ask', note: '目录树删除', preset: true },
    { id: 'preset-ask-del-s-q', pattern: 'del /s /q', kind: 'prefix', tier: 'ask', note: '静默递归删除', preset: true },
    { id: 'preset-ask-remove-item-recurse', pattern: 'remove-item\\s+[^&|;]*-recurse', kind: 'regex', tier: 'ask', note: 'PowerShell 递归删除', preset: true },
    { id: 'preset-ask-git-push-force', pattern: 'git push\\s+[^&|;]*(-f\\b|--force)', kind: 'regex', tier: 'ask', note: '强制推送', preset: true },
    { id: 'preset-ask-git-reset-hard', pattern: 'git reset --hard', kind: 'prefix', tier: 'ask', note: '丢弃本地改动', preset: true },
    { id: 'preset-ask-git-clean-fd', pattern: 'git clean\\s+[^&|;]*-[fd]', kind: 'regex', tier: 'ask', note: '未跟踪文件清除', preset: true },
    { id: 'preset-ask-npm-publish', pattern: 'npm publish', kind: 'prefix', tier: 'ask', note: '对外发布', preset: true },
    { id: 'preset-ask-taskkill-f', pattern: 'taskkill /f', kind: 'prefix', tier: 'ask', note: '强杀进程', preset: true },
    { id: 'preset-ask-chmod-recursive', pattern: 'chmod -r', kind: 'prefix', tier: 'ask', note: '递归改权', preset: true },
    { id: 'preset-ask-mkfs', pattern: 'mkfs', kind: 'prefix', tier: 'ask', note: '文件系统创建', preset: true },
    { id: 'preset-ask-dd-if', pattern: 'dd\\s+[^&|;]*if=', kind: 'regex', tier: 'ask', note: '磁盘镜像写入', preset: true },
    { id: 'preset-ask-curl-pipe-shell', pattern: 'curl[^&|;]*\\|\\s*(sh|bash|zsh|pwsh|powershell)\\b', kind: 'regex', tier: 'ask', note: '远程脚本直接执行', preset: true },
    { id: 'preset-ask-wget-pipe-shell', pattern: 'wget[^&|;]*\\|\\s*(sh|bash|zsh|pwsh|powershell)\\b', kind: 'regex', tier: 'ask', note: '远程脚本直接执行', preset: true },
    // H-5（安全复核 2026-11-29 P0）：编码/表达式执行面（解释器直通——原清单零覆盖；双边界
    // 锚定——`iex-template` 等标识符不误伤）
    { id: 'preset-ask-pwsh-encoded', pattern: '(?:^|\\s)(-enc|-encodedcommand)\\b', kind: 'regex', tier: 'ask', note: 'PowerShell 编码命令', preset: true },
    { id: 'preset-ask-iex', pattern: '(?:^|\\s)(iex|invoke-expression)(?=\\s|\\(|$)', kind: 'regex', tier: 'ask', note: '表达式动态执行', preset: true },
    // 0.36.1（清单 C13 ①）：git / npm 带全局选项即 ask——命令名后紧跟 `-` 起头的 token 即全局选项位
    //（子命令是无 `-` 的词，其选项在子命令之后）。旧 ask 规则要求 `git push` / `git reset --hard` 相邻，
    // 插入 `-C` / `-c` / `--git-dir=` 即可绕开；`-C` / `--git-dir` / `--work-tree` / `npm --prefix` 还会把
    // 操作指向别的目录。边界 = 段首 / 空白 / 引号（`cmd /c "git -C x …"` 的原始段可测）。
    { id: 'preset-ask-git-global-opts', pattern: '(?:^|[\\s"\'])git(?:\\.exe)?\\s+-', kind: 'regex', tier: 'ask', note: 'git 带全局选项（可切换仓库目录 / 改写配置——先确认目标）', preset: true },
    { id: 'preset-ask-npm-global-opts', pattern: '(?:^|[\\s"\'])npm(?:\\.cmd)?\\s+-', kind: 'regex', tier: 'ask', note: 'npm 带全局选项（可切换项目目录 / 注册源——先确认目标）', preset: true },
  ]
  return { version: 1, updatedAt: Date.now(), rules }
}

/** 设置面校验（commandSecurity:set 入口；违规 fail-visible；regex 非法编译 = 当场拒绝） */
export function validateCommandSecuritySettings(input: unknown): CommandSecuritySettings {
  const p = (input ?? {}) as Record<string, unknown>
  if (p['version'] !== 1) throw new Error('CAR-E-DESKTOP: commandSecurity.set version 必须为 1')
  const rawRules = p['rules']
  if (!Array.isArray(rawRules)) throw new Error('CAR-E-DESKTOP: commandSecurity.set 缺少 rules（数组）')
  if (rawRules.length > COMMAND_RULE_MAX) throw new Error(`CAR-E-DESKTOP: 规则数超上限（${COMMAND_RULE_MAX}）`)
  const rules: CommandRule[] = rawRules.map((r, i) => {
    const o = (r ?? {}) as Record<string, unknown>
    const id = typeof o['id'] === 'string' && o['id'].trim() ? o['id'].trim() : `cmd-${i + 1}`
    const pattern = o['pattern']
    if (typeof pattern !== 'string' || pattern.trim().length === 0 || pattern.length > COMMAND_PATTERN_MAX) {
      throw new Error(`CAR-E-DESKTOP: 规则 #${i + 1}（${id}）pattern 非法（非空 string ≤${COMMAND_PATTERN_MAX}）`)
    }
    const kind = o['kind']
    if (typeof kind !== 'string' || !COMMAND_PATTERN_KINDS.includes(kind as CommandPatternKind)) {
      throw new Error(`CAR-E-DESKTOP: 规则 #${i + 1}（${id}）kind 非法——仅 prefix/regex`)
    }
    if (kind === 'regex') {
      try {
        new RegExp(pattern)
      } catch (e) {
        throw new Error(`CAR-E-DESKTOP: 规则 #${i + 1}（${id}）regex 编译失败——${e instanceof Error ? e.message : '非法表达式'}`)
      }
      // L-5：ReDoS 启发式（嵌套量词签名）——fail-visible 拒绝（用户正则无超时面）
      if (isRedosSuspicious(pattern)) {
        throw new Error(`CAR-E-DESKTOP: 规则 #${i + 1}（${id}）regex 涉嵌套量词（ReDoS 启发式拒绝——L-5）——请改写为无嵌套量词形态`)
      }
    }
    const tier = o['tier']
    if (typeof tier !== 'string' || !COMMAND_TIERS.includes(tier as CommandTier)) {
      throw new Error(`CAR-E-DESKTOP: 规则 #${i + 1}（${id}）tier 非法——仅 allow/ask/deny`)
    }
    const rule: CommandRule = { id, pattern, kind: kind as CommandPatternKind, tier: tier as CommandTier }
    if (typeof o['note'] === 'string' && o['note'].trim()) rule.note = o['note'].trim().slice(0, 200)
    if (o['preset'] === true) rule.preset = true
    return rule
  })
  return { version: 1, updatedAt: typeof p['updatedAt'] === 'number' ? p['updatedAt'] : Date.now(), rules }
}

// ── 匹配管线（引号感知切段 → 归一 → 命令位剥壳 → 首中即停） ──

/** haystack 归一：小写折叠 + 连续空白折叠单空格（双空格插空不构成绕过）+ 去首尾空白 */
function normalizeCommand(command: string): string {
  return command.toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * 引号感知切段（H-5 P0）：双引号字面量内不切（spawn 基底 = cmd /d /s /c——cmd 方言仅双引号
 * 为引号语义，单引号是普通字符故不豁免）；段界 = `&` `|` `;` `(` `)` 与换行（\r\n/\r/\n）。
 * 原实现 `split(/&&|\|\||;|\|/)` 漏单 `&` 与换行 = 6 条 deny 全可绕（安全复核实锤复现）。
 */
const SEGMENT_BREAK = /[&|;()\r\n]/u

function splitCommandSegments(raw: string): { segments: string[]; unparseable: boolean } {
  const segments: string[] = []
  let buf = ''
  let inQuotes = false
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!
    if (c === '"') {
      inQuotes = !inQuotes
      buf += c
    } else if (!inQuotes && SEGMENT_BREAK.test(c)) {
      const seg = buf.trim()
      if (seg) segments.push(seg)
      buf = ''
    } else {
      buf += c
    }
  }
  const tail = buf.trim()
  if (tail) segments.push(tail)
  return { segments, unparseable: inQuotes }
}

/**
 * 命令位剥壳候选集（H-5）：prefix 规则对「裸段 + 剥壳候选」全体对质——`start` / `call` /
 * `cmd[.exe] [/c|/k]` / `pwsh|powershell[.exe]` / `sh|bash|zsh [-c]` 包装层逐层剥离；
 * 前置引号块两形态并测（unwrap 内容 = `cmd /c "shutdown …"`；去标题块 = `start "标题" shutdown`）。
 * 剥壳只增匹配面不改裸段语义（良性命令零命中路径不变）。
 */
function prefixCandidates(segment: string): string[] {
  const out = new Set<string>([segment])
  let frontier = [segment]
  for (let depth = 0; depth < 6 && frontier.length; depth++) {
    const next: string[] = []
    for (const s of frontier) {
      const q = /^("[^"]*")\s*(.*)$/u.exec(s)
      if (q) {
        if (q[1]) next.push(q[1]!.slice(1, -1).trim()) // 引号块内容展开（quoted 命令体）
        if (q[2]) next.push(q[2]!.trim()) // 引号块按标题剥除（start 标题语义）
      }
      const w = /^(start|call|cmd|cmd\.exe|pwsh|pwsh\.exe|powershell|powershell\.exe|sh|bash|zsh)(\s+|$)/u.exec(s)
      if (w) next.push(s.slice(w[0]!.length).trim())
      const f = /^(\/c|\/k|-c|-command|-enc|-encodedcommand)(\s+|$)/u.exec(s)
      if (f) next.push(s.slice(f[0]!.length).trim())
    }
    frontier = []
    for (const s of next) {
      if (s && !out.has(s)) {
        out.add(s)
        frontier.push(s)
      }
    }
  }
  return [...out]
}

/** fail-closed 合成规则（H-5：引号不闭合等无法解析输入 → ask 人审，禁静默放行） */
const FAIL_CLOSED_RULE: CommandRule = {
  id: 'failclosed-unparsed',
  pattern: '',
  kind: 'prefix',
  tier: 'ask',
  note: '命令解析失败（引号不闭合）——fail-closed 人审',
}

/** 全量匹配：按规则序返回**全部**命中的规则——首条决定 tier（首中即停语义不变）；其后仍命中的 ask 规则供
 *  0.36.1（清单 C13 ②）「复合命令全部豁免才放行 + 确认卡逐条列出」使用。prefix = 各段候选集（裸段+剥壳）前缀；
 *  regex = 全命令 + 各段双测（段保留原始形态）。规则上限 100、命令上限 2000 字符——全量扫描零可感开销 */
function matchAll(rules: readonly CommandRule[], compiled: readonly (RegExp | null)[], haystack: string, segments: string[]): CommandRule[] {
  const candidates = segments.map(prefixCandidates)
  const hits: CommandRule[] = []
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]!
    if (rule.kind === 'prefix') {
      const pat = rule.pattern.toLowerCase()
      if (candidates.some((list) => list.some((c) => c.startsWith(pat)))) hits.push(rule)
      continue
    }
    const re = compiled[i]
    if (!re) continue // 编译失败 = inert（validate 已拒非法 regex——盘上手改兜底，禁抛到授权路径）
    if (re.test(haystack) || segments.some((seg) => re.test(seg))) hits.push(rule)
  }
  return hits
}

// ── 引擎（store 闭包；规则缓存键 = settings 序列化——set/reset 后自动失效） ──

export interface CommandSecurityStoreLike {
  get(): CommandSecuritySettings
}

export interface CommandSecurityEngine {
  /** 规则面判定（authorize ⓪⁴ 编排入口）；null = 未命中（直落既有授权编排） */
  decide(command: string): CommandDecision | null
  /** 执行面硬校验兜底（tools.ts hardReject 先例）：deny 命中 → 错误消息；否则 null */
  hardReject(command: string): string | null
  settings(): CommandSecuritySettings
}

export function createCommandSecurityEngine(store: CommandSecurityStoreLike): CommandSecurityEngine {
  let cacheKey = ''
  let cachedRules: readonly CommandRule[] = []
  let cachedCompiled: readonly (RegExp | null)[] = []
  const rulesNow = (): readonly CommandRule[] => {
    const s = store.get()
    const key = JSON.stringify(s.rules)
    if (key !== cacheKey) {
      cacheKey = key
      cachedRules = s.rules
      cachedCompiled = s.rules.map((r) => {
        if (r.kind !== 'regex') return null
        try {
          // L-5 兜底：盘上手改绕过 validate 的 ReDoS 启发式形态 = inert 跳过（禁抛到授权路径）
          if (isRedosSuspicious(r.pattern)) return null
          return new RegExp(r.pattern)
        } catch {
          return null
        }
      })
    }
    return cachedRules
  }
  const decide = (command: string): CommandDecision | null => {
    if (typeof command !== 'string' || command.trim().length === 0) return null
    const { segments: rawSegments, unparseable } = splitCommandSegments(command)
    if (unparseable) return { tier: 'ask', rule: FAIL_CLOSED_RULE, askRules: [FAIL_CLOSED_RULE] } // H-5：无法解析 = fail-closed 人审
    const haystack = normalizeCommand(command)
    if (!haystack) return null
    const segments = rawSegments.map(normalizeCommand).filter((s) => s.length > 0)
    if (segments.length === 0) return null
    const hits = matchAll(rulesNow(), cachedCompiled, haystack, segments)
    const hit = hits[0]
    if (!hit) return null
    // 0.36.1（清单 C13 ②）：ask 判定附带全部命中的 ask 规则（只收 ask 档——首中之后仍命中的用户 allow /
    // deny 规则不改 tier，也不进确认卡）
    if (hit.tier === 'ask') return { tier: 'ask', rule: hit, askRules: hits.filter((r) => r.tier === 'ask') }
    return { tier: hit.tier, rule: hit }
  }
  return {
    decide,
    hardReject(command) {
      const d = decide(command)
      if (d && d.tier === 'deny') {
        return `CAR-E-DESKTOP: bash_run 被命令安全规则拒绝（${d.rule.id}: ${d.rule.note ?? d.rule.pattern}）——执行面硬校验兜底`
      }
      return null
    },
    settings: () => store.get(),
  }
}

// ── M-7（安全复核 2026-11-29 P0）：preset 红线保护（「不可删、只能收紧」；fileSecurity 同构） ──

const TIER_RANK: Record<CommandTier, number> = { allow: 0, ask: 1, deny: 2 }

/**
 * preset 保护合并（store.set 消费面；纯函数可测）：
 *  - 锚定：出厂 preset id 的 pattern/kind 必须恒等，tier 只允许收紧（allow<ask<deny）——
 *    放宽/改模式 = fail-visible 抛错（禁静默修正；flag-independent——payload 漏 preset 标记同受保护）；
 *  - deny 红线（出厂 deny 段）恒前置整块输出，不可被任何 payload 规则遮蔽（首中即停语义下的
 *    「前置 allow 抹掉 deny」攻击面收口）；ask preset 缺席 = 工厂版尾部恢复——用户 allow 规则
 *    保留既有「前置抑制 ask」语义（zb19-wb5 规则序判据）；
 *  - 非出厂 id 声明 preset:true = 抛错（preset 标记不可伪造）。
 */
export function enforceProtectedCommandPresets(rules: CommandRule[]): CommandRule[] {
  const factory = factoryCommandSecuritySettings().rules.filter((r) => r.preset === true)
  const byId = new Map(factory.map((r) => [r.id, r] as const))
  for (const r of rules) {
    const f = byId.get(r.id)
    if (!f) {
      if (r.preset === true) throw new Error(`CAR-E-DESKTOP: preset 标记不可伪造（${r.id} 非出厂预设）`)
      continue
    }
    if (r.pattern !== f.pattern || r.kind !== f.kind) {
      throw new Error(`CAR-E-DESKTOP: preset 规则锚定校验失败（${r.id}——pattern/kind 不可改，只能收紧 tier）`)
    }
    if (TIER_RANK[r.tier] < TIER_RANK[f.tier]) {
      throw new Error(`CAR-E-DESKTOP: preset 规则放宽被拒（${r.id}——${f.tier} → ${r.tier}，只能收紧）`)
    }
  }
  const denyIds = new Set(factory.filter((r) => r.tier === 'deny').map((r) => r.id))
  const denyBlock = factory.filter((r) => r.tier === 'deny').map((f) => rules.find((r) => r.id === f.id) ?? f)
  const rest = rules.filter((r) => !denyIds.has(r.id))
  const restoredAsk = factory.filter((r) => r.tier !== 'deny' && !rules.some((r2) => r2.id === r.id))
  return [...denyBlock, ...rest, ...restoredAsk]
}
