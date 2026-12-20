/**
 * T-FV-2 后台 bash 任务管理器（宿主侧组合，内核零加法；per-session 挂 SessionHandle——SubagentManager 同款）
 *
 * 口径：
 *  - **执行基底 = child_process.spawn 系统默认 shell**（win32: ComSpec /d /s /c；posix: /bin/sh -c）。
 *    内核 SandboxExecutor（seam）= Linux landlock **前台同步面**（ExecResult 一次性返回，无后台
 *    句柄/流式/kill）——不适用后台形态；Windows 本就降级。安全兜底 = M3 授权门（工具
 *    declaredSideEffect='write'：只读策略硬拒 / 默认策略人审门 / 会话内放行 grant 缓存）+
 *    命令安全规则面 = WB-5（v0.19 C2 已接：commandSecurity 引擎 deny/ask 三档清单 + authorize ⓪⁴
 *    确认门；本文件承担执行侧 deny re-check 纵深兜底——原「S4 待接」注记销号）；
 *  - **落链叙事 = 父链 system kind + payload.type**（EventKind 零新增，subagent/* 同款先例）：
 *    `bash/start {taskId, command, cwd}` 先落（孤儿口径同 spawn——崩溃于启动即孤链可收割；
 *    M-10 安全复核 2026-11-29 P1：command 过 redact 后落链 + meta.secretsRedacted 计数——
 *    K-FS-4「链上不得进密钥原文」在 bash/start 通路兑现；授权卡面为内存态原文，与链面分立）；
 *    `bash/exit {taskId, exitCode, durationMs, outputBytes, stopped?}` 进程 close 落；
 *    `bash/kill {taskId, reason}` 终止信号落。**输出内容不进链**（可能含密钥/超量）——
 *    读取面 bash:output 过内核 redact()（K-FS-4）后返回尾部窗口；
 *  - **护栏 fail-visible**：并发 ≤4（CAR-E-BASH-CONC）/ command ≤2000 字符 / cwd 必须在
 *    工作区内（词法解析，fsReadTool 兜底同口径）/ 输出环形缓冲 512KB 尾部语义；
 *  - **H-4（安全复核 2026-11-29 P1）**：spawn env = 白名单（./childEnv.ts buildChildEnv——
 *    不再整继承 process.env，端点 Key 等机密不出进程边界）；
 *  - **孤儿收割**：宿主重启后链上 bash/start 无对应 exit/kill = 死进程——attach 时补
 *    `bash/exit {stopped:true, note:'宿主重启收割'}`（K2 recoverChildSessions 补记先例），
 *    防派生行态永挂「运行中」；
 *  - **停止 = 终止信号**（win32 taskkill /t /f 杀进程树，posix child.kill）；kill 后 close
 *    事件以 stopped:true 收口。级联：abortTurn → abortAll（turn 中断杀全部任务）/ close → closeAll。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { isAbsolute, relative, resolve } from 'node:path'
import { redact, type SessionLog } from '@lqc123qwe/car-runtime'
import { buildChildEnv } from './childEnv.ts'
import type { CommandSecurityEngine } from './commandSecurity.ts'
import type { HostToolDef } from './types.ts'

/** Q-BT 护栏参数（首版常量；car.config 化 = 后备候选） */
export const BASH_MAX_CONCURRENT = 4
/** L-1（安全复核 2026-11-29 低危）：全局并发帽——per-session 帽在多会话 × 子代理下叠加（4×N），全局封顶 */
export const BASH_GLOBAL_MAX_CONCURRENT = 16
export const BASH_COMMAND_MAX_CHARS = 2000
export const BASH_OUTPUT_CAP = 512 * 1024
/** bash_output 回读面（2026-12-20 长任务实战缺口三）：尾部窗口缺省 / 上限（字符）与运行中等待缺省 / 上限（ms） */
export const BASH_OUTPUT_TAIL_CHARS = 4000
export const BASH_OUTPUT_TAIL_MAX_CHARS = 12_000
export const BASH_OUTPUT_WAIT_MS = 2000
export const BASH_OUTPUT_WAIT_MAX_MS = 10_000
/** L-1：后台任务最长存活时间（0 = 不限）——无界存活 = 孤儿进程面 */
export const BASH_TASK_MAX_LIFETIME_MS = 30 * 60_000

/** F-P3（0.21.1，2026-11-30 真实使用反馈）：探测挂起字节上限——cap 内绝不误判，超限强制 utf8 终判 */
const CONSOLE_SNIFF_CAP = 4096

/**
 * F-P3 控制台输出编码嗅探解码器（write/end 同 StringDecoder 接口——调用点零改）。
 * 痛点：win32 cmd.exe 错误消息为 GBK（代码页 936）——固定 utf8 解码成替换符方块
 * （「'ls' 不是内部或外部命令…」61B 读取面不可辨，K-FS-4 脱敏面正常但编码面失真）。
 * 方案：字节级 UTF-8 严格校验（手写增量状态机，零依赖）→ 合法直通 utf8 流式解码；
 * 无效序列 = GBK 判定（TextDecoder('gbk')，Electron/Node full-icu 恒可用，try/catch
 * 兜底），挂起的原始字节全量重喂无损切换（ASCII 区间两编码同义——GB 首字节在
 * utf8 探测期即抛无效，挂起残留仅限误入 lead 区间的极小概率字节）。
 * posix 同用（合法 utf8 直通语义一致）。已知边界：同任务先 utf8 后 GBK 混流按
 * 首判 utf8（后续 GBK 高位字节解为替换符——控制台整段同编码为主流形态，登记）。
 */
/** F-P3 控制台输出编码嗅探解码器（export 仅测试面 zb21-1——产品消费点仅本文件 onChunk/close 路径） */
export class ConsoleDecoder {
  private pending: Buffer[] = []
  private pendingBytes = 0
  /** utf8 校验状态机：>0 = 还需 n 个 continuation 字节（10xxxxxx） */
  private needCont = 0
  private decided: 'utf8' | 'gbk' | null = null
  private utf8 = new TextDecoder('utf-8')
  private gbk: TextDecoder | null = null

  write(d: Buffer): string {
    if (this.decided === 'utf8') return this.utf8.decode(d, { stream: true })
    if (this.decided === 'gbk') return this.gbk!.decode(d, { stream: true })
    this.pending.push(d)
    this.pendingBytes += d.length
    if (!this.checkUtf8(d)) {
      this.decided = 'gbk'
      if (!this.gbk) {
        try { this.gbk = new TextDecoder('gbk') } catch { this.gbk = this.utf8 }
      }
      let out = ''
      for (const p of this.pending) out += this.gbk!.decode(p, { stream: true })
      this.pending = []
      this.pendingBytes = 0
      return out
    }
    if (this.pendingBytes > CONSOLE_SNIFF_CAP) {
      this.decided = 'utf8'
      let out = ''
      for (const p of this.pending) out += this.utf8.decode(p, { stream: true })
      this.pending = []
      this.pendingBytes = 0
      return out
    }
    return '' // 探测挂起——等待更多字节或 end() 终判
  }

  end(): string {
    if (this.decided === null) {
      this.decided = 'utf8' // 收口仍未判定 = 全程 ASCII / 尾前缀挂起——utf8 终判
      let out = ''
      for (const p of this.pending) out += this.utf8.decode(p, { stream: true })
      this.pending = []
      this.pendingBytes = 0
      return out + this.utf8.decode()
    }
    return this.decided === 'gbk' ? this.gbk!.decode() : this.utf8.decode()
  }

  /** utf8 严格校验（增量——跨 chunk 挂起 continuation 正确持有） */
  private checkUtf8(buf: Buffer): boolean {
    for (let i = 0; i < buf.length; i++) {
      const b = buf[i]!
      if (this.needCont > 0) {
        if ((b & 0xc0) !== 0x80) return false
        this.needCont--
      } else if (b < 0x80) {
        continue
      } else if ((b & 0xe0) === 0xc0) {
        this.needCont = 1
      } else if ((b & 0xf0) === 0xe0) {
        this.needCont = 2
      } else if ((b & 0xf8) === 0xf0) {
        this.needCont = 3
      } else {
        return false // 悬空 continuation / 0xf8+ 非法 lead
      }
    }
    return true
  }
}

export interface BashOutputResult {
  taskId: string
  running: boolean
  exitCode: number | null
  durationMs: number | null
  /** 尾部窗口（已过内核 redact 脱敏——密钥面不渲染不落读取面） */
  tail: string
  /** 输出总量超过缓冲上限 = 尾部窗口非全量 */
  truncated: boolean
  outputBytes: number
  stopped: boolean
}

export interface BashManagerDeps {
  parentLog: SessionLog
  workspaceRoot: string
  /** C7（AD-2 · Q-AD2）：自然退出回调（stopped = false 才回调——用户终止/收割不触发接回；
   *  宿主聚合缓冲 → steer 引导落链（自动唤醒档）或仅徽标（提醒档）） */
  onTaskComplete?: (t: { taskId: string; exitCode: number | null; outputBytes: number }) => void
  /** WB-5（v0.19 C2）：命令安全引擎（执行侧 deny re-check 纵深兜底——authorize ⓪⁴ 门拦为主层；
   *  缺省 = 无引擎不拦（测试形态）） */
  commandSecurity?: CommandSecurityEngine
  /** L-1：后台任务最长存活 ms（超限 = 树杀 + bash/kill 落链；0 = 不限；缺省 BASH_TASK_MAX_LIFETIME_MS） */
  lifetimeMs?: number
}

interface TaskEntry {
  taskId: string
  command: string
  cwd: string
  child: ChildProcess
  startedAt: number
  killed: boolean
  finished: boolean
  exitCode: number | null
  stopped: boolean
  outputBytes: number
  /** 环形缓冲（尾部语义——超上限从头部截除） */
  chunks: string[]
  bytes: number
  /** L-1：多字节字符跨 chunk 边界的解码头；F-P3：编码嗅探（utf8 探测 → GBK 回退） */
  decoder: ConsoleDecoder
  /** L-1：最长存活计时器（close/kill 收口清除） */
  lifetimeTimer: ReturnType<typeof setTimeout> | null
}

/** L-1：全局并发计数（跨 BashTaskManager 实例——多会话 × 子代理叠加面的全局封顶） */
let globalActive = 0

export class BashTaskManager {
  private readonly tasks = new Map<string, TaskEntry>()
  private readonly deps: BashManagerDeps

  constructor(deps: BashManagerDeps) {
    this.deps = deps
  }

  activeCount(): number {
    let n = 0
    for (const t of this.tasks.values()) if (!t.finished) n++
    return n
  }

  /**
   * 模型工具面：bash_run（declaredSideEffect='write'——M3 授权门 + 只读策略硬拒真值在 authorize）
   * + bash_output（declaredSideEffect='readonly'——输出尾部回读；授权门 ⓪⁼ 读面直判）。
   */
  tools(): HostToolDef[] {
    return [this.runTool(), this.outputTool()]
  }

  private runTool(): HostToolDef {
    return {
      name: 'bash_run',
      declaredSideEffect: 'write',
      description:
        '后台执行系统 shell 命令（Windows=cmd /d/s/c；posix=sh -c），立即返回任务 id 不阻塞。' +
        '命令输出不随本工具返回——须用 bash_output 按 taskId 取回尾部与退出码（短命令启动后直接调用即可，它会等待至多数秒）。' +
        'Windows 环境 = cmd.exe：用 dir/where/type/copy 等 cmd 语法（无 ls/grep/cat 等 Unix 命令——调用会报错）；' +
        '输出编码自动嗅探（utf8/GBK）。参数：command（命令行）、cwd?（工作目录，必须在工作区内，缺省 = 工作区根）。' +
        '启动/退出/停止均落审计链。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要后台执行的命令行' },
          cwd: { type: 'string', description: '可选工作目录（工作区内相对或绝对路径；缺省 = 工作区根）' },
        },
        required: ['command'],
      },
      run: async (args) => {
        const a = (args ?? {}) as Record<string, unknown>
        const command = typeof a['command'] === 'string' ? a['command'] : ''
        const cwd = typeof a['cwd'] === 'string' && a['cwd'] ? a['cwd'] : undefined
        return this.run(command, cwd)
      },
    }
  }

  /** 启动后台任务（bash/start 先落——孤儿收割口径；护栏 fail-visible，禁静默排队） */
  run(command: string, cwdArg?: string): { ok: true; taskId: string; state: 'running'; note: string } {
    if (!command || !command.trim()) throw new Error('CAR-E-DESKTOP: bash_run 缺少 command')
    if (command.length > BASH_COMMAND_MAX_CHARS) {
      throw new Error(`CAR-E-DESKTOP: bash_run 命令超长（${command.length} > ${BASH_COMMAND_MAX_CHARS} 字符）`)
    }
    const active = this.activeCount()
    if (active >= BASH_MAX_CONCURRENT) {
      throw new Error(`CAR-E-BASH-CONC: 后台任务并发超上限（${active} ≥ ${BASH_MAX_CONCURRENT}）——先等待或停止既有任务`)
    }
    // L-1：全局并发帽（多会话 × 子代理叠加面——全局封顶 fail-visible）
    if (globalActive >= BASH_GLOBAL_MAX_CONCURRENT) {
      throw new Error(`CAR-E-BASH-CONC: 全局后台任务并发超上限（${globalActive} ≥ ${BASH_GLOBAL_MAX_CONCURRENT}）——L-1 多会话叠加封顶`)
    }
    // cwd 词法校验（fsReadTool 兜底同口径）：工作区内相对路径或绝对路径，越界 fail-visible
    const cwd = cwdArg ? (isAbsolute(cwdArg) ? cwdArg : resolve(this.deps.workspaceRoot, cwdArg)) : this.deps.workspaceRoot
    const rel = relative(resolve(this.deps.workspaceRoot), resolve(cwd))
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`CAR-E-DESKTOP: bash_run cwd 越界（${cwdArg}）——仅允许工作区内目录`)
    }
    // WB-5 执行侧 re-check（tools.ts hardReject 先例——纵深双层：authorize ⓪⁴ 门拦为主层，
    // 本处兜底直调形态；拒于 bash/start 落链前 = BT-3 零 start 行判据同款）
    const hard = this.deps.commandSecurity?.hardReject(command)
    if (hard) throw new Error(hard)
    const taskId = 'BK-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
    // M-10（安全复核 2026-11-29 P1）：链面命令脱敏（零命中 = meta 缺省逐字节不变；
    // 授权卡/执行面 = 内存态原文——链即真值但链不存密钥原文，K-FS-4）
    const cmdRedacted = redact(command)
    // bash/start 先落链（subagent/spawn 孤儿口径：崩溃于其后 = 孤儿可收割）
    this.deps.parentLog.append(
      'runtime', 'system', 'session',
      { type: 'bash/start', taskId, command: cmdRedacted.redacted, cwd },
      cmdRedacted.redactedCount > 0 ? { secretsRedacted: cmdRedacted.redactedCount } : undefined,
    )
    // H-4：子进程环境 = 白名单（端点 Key 等机密不出进程边界——复核 H-4 继承面收口）
    const childEnv = buildChildEnv()
    const isWin = process.platform === 'win32'
    // L-2（安全复核 2026-11-29 低危）：spawn shell 形态——Node 对 shell 选项走
    // windowsVerbatimArguments（命令串原样交 /d /s /c——手工 argv 形态下 Node 把内部
    // `"` 转义成 \" 的 cmd 语义漂移面收口）；posix detached = 进程组（L-1 树杀前提）
    const child = spawn(command, {
      cwd,
      windowsHide: true,
      env: childEnv,
      shell: isWin ? (process.env['ComSpec'] ?? 'cmd.exe') : '/bin/sh',
      ...(isWin ? {} : { detached: true }),
    })
    // F-P3：编码嗅探解码头（utf8 探测 → GBK 回退——win32 cmd 错误消息面收口）
    const decoder = new ConsoleDecoder()
    const entry: TaskEntry = {
      taskId,
      command,
      cwd,
      child,
      startedAt: Date.now(),
      killed: false,
      finished: false,
      exitCode: null,
      stopped: false,
      outputBytes: 0,
      chunks: [],
      bytes: 0,
      decoder,
      lifetimeTimer: null,
    }
    this.tasks.set(taskId, entry)
    globalActive++
    // L-1：最长存活时间（超限 = 树杀 + bash/kill 落链——无界存活孤儿面收口；0 = 不限）
    const lifetimeMs = this.deps.lifetimeMs ?? BASH_TASK_MAX_LIFETIME_MS
    if (lifetimeMs > 0) {
      entry.lifetimeTimer = setTimeout(() => {
        if (entry.finished) return
        try {
          this.kill(taskId, `max-lifetime exceeded（${lifetimeMs}ms——L-1 后台任务最长存活收口）`)
        } catch { /* 已收口——竞态容错 */ }
      }, lifetimeMs)
    }
    const onChunk = (d: Buffer): void => {
      if (entry.finished) return
      entry.outputBytes += d.length
      // L-1：流式解码头（多字节序列跨 chunk 边界不切断）；F-P3：探测挂起返回 '' 不推空串
      const piece = decoder.write(d)
      if (piece) entry.chunks.push(piece)
      entry.bytes += d.length
      while (entry.bytes > BASH_OUTPUT_CAP && entry.chunks.length > 1) {
        const drop = entry.chunks.shift()!
        entry.bytes -= Buffer.byteLength(drop, 'utf8')
      }
    }
    child.stdout?.on('data', onChunk)
    child.stderr?.on('data', onChunk)
    child.on('close', (code) => {
      entry.finished = true
      if (entry.lifetimeTimer) clearTimeout(entry.lifetimeTimer)
      globalActive = Math.max(0, globalActive - 1)
      // L-1：解码器收口 flush（驻留的部分多字节序列落定）
      const tail = decoder.end()
      if (tail) entry.chunks.push(tail)
      entry.exitCode = typeof code === 'number' ? code : null
      if (entry.killed) entry.stopped = true
      // bash/exit 落链（输出内容不进链——outputBytes 为唯一体量事实）
      this.deps.parentLog.append('runtime', 'system', 'session', {
        type: 'bash/exit',
        taskId,
        exitCode: entry.exitCode,
        durationMs: Date.now() - entry.startedAt,
        outputBytes: entry.outputBytes,
        ...(entry.stopped ? { stopped: true } : {}),
      })
      // C7（AD-2）：自然退出接回回调（stopped 不触发——用户终止是显式动作，无「等待语义」待闭合）
      if (!entry.stopped) this.deps.onTaskComplete?.({ taskId, exitCode: entry.exitCode, outputBytes: entry.outputBytes })
    })
    return { ok: true, taskId, state: 'running', note: '后台任务已启动（bash/start 落链）——输出不随本结果返回，请用 bash_output 读取尾部与退出码' }
  }

  /**
   * bash_output（2026-12-20 长任务实战缺口三）：bash_run 只回任务 id，模型无从回读输出 = 盲跑（实测
   * 发完命令即按「应该成功了」继续）。读面 = output() 同口径（过 redact）；尾部窗口有界（缺省
   * BASH_OUTPUT_TAIL_CHARS、上限 BASH_OUTPUT_TAIL_MAX_CHARS）；任务仍在运行时**有界等待**（缺省
   * BASH_OUTPUT_WAIT_MS、上限 BASH_OUTPUT_WAIT_MAX_MS）——短命令一次调用即拿到结果，长任务返回
   * running=true 与当前尾部。输出内容不另落叙事（toolResult 即模型可见面——fs_read 同口径）。
   */
  private outputTool(): HostToolDef {
    return {
      name: 'bash_output',
      declaredSideEffect: 'readonly',
      description:
        '读取后台任务（bash_run 返回的 taskId）的输出尾部与状态：running / exitCode / durationMs / tail。' +
        '任务仍在运行时最多等待 waitMs 再返回——长任务会返回 running=true 与当前尾部，需要最终结果请稍后再查，不要连续空转轮询。' +
        '参数：taskId（必填）、maxChars?（尾部字符数，缺省 4000、上限 12000）、waitMs?（缺省 2000、上限 10000）。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'bash_run 返回的任务 id' },
          maxChars: { type: 'integer', description: '可选：返回的尾部字符数（缺省 4000，上限 12000）' },
          waitMs: { type: 'integer', description: '可选：任务仍在运行时最多等待的毫秒数（缺省 2000，上限 10000；0 = 不等待）' },
        },
        required: ['taskId'],
      },
      run: async (args) => {
        const a = (args ?? {}) as Record<string, unknown>
        const taskId = typeof a['taskId'] === 'string' ? a['taskId'] : ''
        if (!taskId) throw new Error('CAR-E-DESKTOP: bash_output 缺少 taskId')
        // 缺省回退；非法值回缺省（禁 fail-open 到无界）；数值字符串容忍（模型偶发 "4000" 形态）
        const pick = (v: unknown, fallback: number, max: number, min: number): number => {
          const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
          return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback
        }
        const maxChars = pick(a['maxChars'], BASH_OUTPUT_TAIL_CHARS, BASH_OUTPUT_TAIL_MAX_CHARS, 1)
        const waitMs = pick(a['waitMs'], BASH_OUTPUT_WAIT_MS, BASH_OUTPUT_WAIT_MAX_MS, 0)
        let r = this.output(taskId)
        const entry = this.tasks.get(taskId)!
        const waitedFrom = Date.now()
        // 等待期只看 finished 标记（不重复做整缓冲 redact——512KB × 每 100ms 的无谓开销）
        while (!entry.finished) {
          const left = waitedFrom + waitMs - Date.now()
          if (left <= 0) break
          await new Promise<void>((resolve) => setTimeout(resolve, Math.min(100, left)))
        }
        if (entry.finished || Date.now() - waitedFrom > 0) r = this.output(taskId)
        const tail = r.tail.length > maxChars ? r.tail.slice(-maxChars) : r.tail
        return {
          ok: true,
          taskId,
          running: r.running,
          exitCode: r.exitCode,
          durationMs: r.durationMs,
          tail,
          /** 尾部窗口之外还有输出（本次未返回） */
          tailTruncated: r.tail.length > maxChars,
          /** 输出总量超过环形缓冲上限（更早的输出已丢弃） */
          truncated: r.truncated,
          outputBytes: r.outputBytes,
          stopped: r.stopped,
          note: r.stopped
            ? '任务已被终止——以上为终止前的输出尾部'
            : r.running
              ? `任务仍在运行（已等待 ${Date.now() - waitedFrom}ms）——以上为当前输出尾部；需要最终结果请稍后再查，不要连续空转轮询`
              : r.exitCode === 0
                ? '任务已正常结束（exitCode 0）'
                : `任务已结束但退出码非 0（exitCode ${r.exitCode ?? '信号'}）——按输出尾部判断原因`,
        }
      },
    }
  }

  /** 输出尾部查询（读取面过 redact——K-FS-4；输出内容不落链，链上只有体量事实） */
  output(taskId: string): BashOutputResult {
    const t = this.tasks.get(taskId)
    if (!t) throw new Error(`CAR-E-DESKTOP: 后台任务不存在（${taskId}）`)
    const raw = t.chunks.join('')
    const r = redact(raw)
    return {
      taskId,
      running: !t.finished,
      exitCode: t.exitCode,
      durationMs: Date.now() - t.startedAt,
      tail: r.redacted,
      truncated: t.outputBytes > BASH_OUTPUT_CAP,
      outputBytes: t.outputBytes,
      stopped: t.stopped,
    }
  }

  /** 终止信号（bash/kill 落链；win32 taskkill /t /f 杀进程树，posix child.kill） */
  kill(taskId: string, reason = 'user/model requested kill'): { ok: true; taskId: string; note: string } {
    const t = this.tasks.get(taskId)
    if (!t) throw new Error(`CAR-E-DESKTOP: 后台任务不存在（${taskId}）`)
    if (t.finished) throw new Error(`CAR-E-DESKTOP: 后台任务已结束（${taskId}）——无可停止对象`)
    t.killed = true
    this.deps.parentLog.append('runtime', 'system', 'session', { type: 'bash/kill', taskId, reason })
    if (process.platform === 'win32' && t.child.pid) {
      // 子进程树可能派生孙进程——taskkill /t 树杀（child.kill 只杀 shell 本体）
      spawn('taskkill', ['/pid', String(t.child.pid), '/t', '/f'], { windowsHide: true, env: buildChildEnv() })
    } else {
      // L-1：posix detached 进程组树杀（child.kill 只杀 shell 本体——孙进程残留面收口）
      try {
        process.kill(-t.child.pid!, 'SIGTERM')
      } catch {
        try { t.child.kill('SIGTERM') } catch { /* 已退——收口容错 */ }
      }
    }
    return { ok: true, taskId, note: '已发终止信号——进程树终止后以 bash/exit(stopped) 收口' }
  }

  /** 孤儿收割（attach 时调用）：链上 bash/start 无 exit/kill = 前宿主进程死任务，补 stopped 收口 */
  reapOrphans(): number {
    const started = new Map<string, boolean>()
    for (const e of this.deps.parentLog.events) {
      if (e.kind !== 'system') continue
      const p = e.payload as Record<string, unknown> | null
      if (!p || typeof p['taskId'] !== 'string') continue
      const type = String(p['type'] ?? '')
      if (type === 'bash/start') started.set(String(p['taskId']), true)
      else if (type === 'bash/exit' || type === 'bash/kill') started.delete(String(p['taskId']))
    }
    let n = 0
    for (const taskId of started.keys()) {
      this.deps.parentLog.append('runtime', 'system', 'session', {
        type: 'bash/exit',
        taskId,
        exitCode: null,
        durationMs: null,
        outputBytes: null,
        stopped: true,
        note: '宿主重启收割（bash/start 无收口——K2 孤儿补记先例）',
      })
      n++
    }
    return n
  }

  /** 级联：turn 中断（abortTurn）——全部运行中任务树杀 */
  abortAll(): void {
    for (const t of [...this.tasks.values()]) {
      if (!t.finished) {
        try {
          this.kill(t.taskId, 'turn-abort cascade')
        } catch {
          /* 已收口竞态 = 忽略（close 事件幂等） */
        }
      }
    }
  }

  /** 级联：会话收口（close）——abortAll 同义（任务不跨会话生命周期） */
  closeAll(): void {
    this.abortAll()
  }
}
