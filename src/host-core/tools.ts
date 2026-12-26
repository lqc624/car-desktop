/**
 * S3-S2 内置工具面（桌面端文件安全设计 §4；S2 D-S2-2 载体升级为三件套）
 *
 * 口径：
 *  - 三动作 ↔ 三工具：读取=fs_read（declaredSideEffect:'readonly'）、写入=fs_write、删除=fs_delete
 *    （'write'——删除是变更面；内核 SideEffect 枚举零改动，K-FS-1 authorizeAll 使读取规则可达）；
 *  - **执行面硬校验兜底（R-FS-3，T-22 纪律延伸）**：deny 规则命中 / 未命中-工作区外两种硬拒情形在
 *    run 起点重验（引擎纯函数重算，幂等零成本）——授权面（authorize）与执行面（run）双保险；
 *    引擎缺席时退回工作区词法校验（S2 语义，非生产装配路径）；
 *  - fs_read：文本读取，256KB 截断 + 二进制探测 fail-visible；**结果过内核 redact() 再落链**
 *    （K-FS-4——JSONL 不可变链上不得进密钥原文，命中仅记 redactedCount）；
 *  - fs_delete：文件删除默认；目录需显式 recursive:true（fail-visible）——非空目录未带该参数拒绝。
 */
import { createHash } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { redact } from '@lqc123qwe/car-runtime'
import type { HostToolDef } from './types.ts'
import {
  buildKnowledgeProvenanceHeader,
  REPO_WIKI_PAGE_REF_CAP,
  truncateHead,
  trustTierOf,
  type KnowledgeTrustInput,
  type KnowledgeTrustTier,
} from '../shared/repoWikiBackflow.ts'
import type { FileAction, FileSecurityEngine } from './fileSecurity.ts'
import type { BackupContext, BackupStore } from './backupStore.ts'
import type { AskQuestion, AskQuestionOption } from '../shared/ipc-contract.ts'

/** 读取截断上限（字节）——超限截断并显性标注，禁静默全量进上下文/链 */
export const FS_READ_MAX_BYTES = 256 * 1024

/** 备份接线面（S3-S3）：store + 会话上下文——SessionHandle 装配时注入 */
export interface BackupWiring {
  store: BackupStore
  ctx: BackupContext
}

/** 先保后变（S3-S3）：变更（覆盖写/删除）前备份；返回 null = 无可保留原件/开关关闭 */
function backupBefore(backup: BackupWiring | undefined, target: string, workspaceRoot: string): { path: string; bytes: number } | null {
  if (!backup) return null
  const rec = backup.store.backupBefore(target, workspaceRoot, backup.ctx)
  return rec ? { path: rec.path, bytes: rec.bytes } : null
}

function requirePath(args: Record<string, unknown>, tool: string): string {
  const raw = args['path']
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error(`CAR-E-DESKTOP: ${tool} 缺少 path（string）`)
  }
  return raw
}

export function fsReadTool(workspaceRoot: string, fileSecurity?: FileSecurityEngine): HostToolDef {
  return {
    name: 'fs_read',
    declaredSideEffect: 'readonly',
    description: '读取文本文件（256KB 截断；二进制文件拒读）。参数：path（工作区内相对或绝对路径）。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '目标文件路径' } },
      required: ['path'],
    },
    run: async (args) => {
      const rawPath = requirePath(args, 'fs_read')
      if (fileSecurity) {
        const msg = fileSecurity.hardReject('read', rawPath, workspaceRoot)
        if (msg) throw new Error(msg)
      } else {
        // 引擎缺席（非生产装配路径）：退回工作区词法校验
        const target = path.resolve(workspaceRoot, rawPath)
        const rel = path.relative(path.resolve(workspaceRoot), target)
        if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`CAR-E-DESKTOP: fs_read 目标越界（${rawPath}）`)
      }
      const target = path.isAbsolute(rawPath) ? rawPath : path.resolve(workspaceRoot, rawPath)
      const st = statSync(target) // 不存在 → ENOENT 成对交回模型（工具错误是结果）
      if (st.isDirectory()) throw new Error(`CAR-E-DESKTOP: fs_read 目标是目录（${rawPath}）——仅支持文件读取`)
      // M-15（安全复核 2026-11-29 P2）：已知 st.size 时只读前 FS_READ_MAX_BYTES+1 字节——
      // 原形态 readFileSync 整读（20GB 日志 = OOM）；限量读 + 截断标注语义不变
      const bytesToRead = FS_READ_MAX_BYTES + 1
      const buf = Buffer.alloc(Math.min(bytesToRead, st.size))
      const fd = openSync(target, 'r')
      try {
        readSync(fd, buf, 0, buf.length, 0)
      } finally {
        closeSync(fd)
      }
      if (buf.subarray(0, Math.min(8192, buf.length)).includes(0)) {
        throw new Error(`CAR-E-DESKTOP: fs_read 目标疑似二进制文件（${rawPath}）——拒读（文本面 only）`)
      }
      const truncated = st.size > FS_READ_MAX_BYTES
      const text = buf.subarray(0, FS_READ_MAX_BYTES).toString('utf8')
      // 落链前脱敏（K-FS-4）：redact 幂等；命中仅记数——链上不进密钥原文
      const r = redact(text)
      return {
        path: rawPath,
        bytes: Buffer.byteLength(r.redacted, 'utf8'),
        totalBytes: st.size, // M-15：限量读后 buf.length ≠ 全件大小——totalBytes 以 stat 为准
        ...(truncated ? { truncated: true, note: `内容超 ${FS_READ_MAX_BYTES} 字节已截断` } : {}),
        redactedCount: r.redactedCount,
        content: r.redacted,
      }
    },
  }
}

export function fsWriteTool(workspaceRoot: string, fileSecurity?: FileSecurityEngine, backup?: BackupWiring): HostToolDef {
  return {
    name: 'fs_write',
    declaredSideEffect: 'write',
    description: '在工作区内写文件。参数：path（工作区内相对或绝对路径）、content（文本内容）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标文件路径' },
        content: { type: 'string', description: '要写入的文本内容' },
      },
      required: ['path', 'content'],
    },
    run: async (args) => {
      const rawPath = requirePath(args, 'fs_write')
      const content = args['content']
      if (typeof content !== 'string') {
        throw new Error('CAR-E-DESKTOP: fs_write 缺少 content（string）')
      }
      if (fileSecurity) {
        const msg = fileSecurity.hardReject('write', rawPath, workspaceRoot)
        if (msg) throw new Error(msg)
      } else {
        const target = path.resolve(workspaceRoot, rawPath)
        const rel = path.relative(path.resolve(workspaceRoot), target)
        if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new Error(`CAR-E-DESKTOP: fs_write 目标越界（${rawPath}）——仅允许工作区内路径`)
        }
      }
      const target = path.isAbsolute(rawPath) ? rawPath : path.resolve(workspaceRoot, rawPath)
      // 先保后变（S3-S3）：覆盖已存在目标前备份——备份失败 throw 即变更不落盘
      const backupRec = backupBefore(backup, target, workspaceRoot)
      mkdirSync(path.dirname(target), { recursive: true })
      writeFileSync(target, content, 'utf8')
      // C6（LF-3 案 B 主）：回执自含指纹（写入时 content 已在内存，一次 hash——toolResult 落链自动
      // 携带；链盘对账免重放。老链无此键 = 对账走案 A 链直推重放，见 reconciliation.ts）
      const sha256 = createHash('sha256').update(content, 'utf8').digest('hex')
      return { ok: true, path: rawPath, bytes: Buffer.byteLength(content, 'utf8'), sha256, ...(backupRec ? { backup: backupRec } : {}) }
    },
  }
}

export function fsDeleteTool(workspaceRoot: string, fileSecurity?: FileSecurityEngine, backup?: BackupWiring): HostToolDef {
  return {
    name: 'fs_delete',
    declaredSideEffect: 'write',
    description: '删除文件；目录需显式 recursive:true。参数：path、recursive?（布尔，仅目录删除需要）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标路径' },
        recursive: { type: 'boolean', description: '目录删除必须显式 true' },
      },
      required: ['path'],
    },
    run: async (args) => {
      const rawPath = requirePath(args, 'fs_delete')
      const recursive = args['recursive'] === true
      const target = path.isAbsolute(rawPath) ? rawPath : path.resolve(workspaceRoot, rawPath)
      // M-15（安全复核 2026-11-29 P2）：规范化目标 === 工作区根 = 硬拒（原形态 ask 档批准即
      // 整树备份+删除——工作区本体不是可删对象；置于规则面/词法面**之前**——任何配置态下 fail-visible）
      if (path.resolve(target) === path.resolve(workspaceRoot)) {
        throw new Error(`CAR-E-DESKTOP: fs_delete 目标是工作区根（${workspaceRoot}）——硬拒（M-15：工作区本体不可删）`)
      }
      if (fileSecurity) {
        const msg = fileSecurity.hardReject('delete', rawPath, workspaceRoot)
        if (msg) throw new Error(msg)
      } else {
        const rel = path.relative(path.resolve(workspaceRoot), target)
        if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new Error(`CAR-E-DESKTOP: fs_delete 目标越界（${rawPath}）`)
        }
      }
      const st = statSync(target) // 不存在 → ENOENT 成对交回模型
      if (st.isDirectory() && !recursive) {
        throw new Error(`CAR-E-DESKTOP: fs_delete 目标是目录（${rawPath}）——目录删除必须显式 recursive:true`)
      }
      // 先保后变（S3-S3）：删除前备份（文件单件 / 目录整树）——失败 throw 即不删
      const backupRec = backupBefore(backup, target, workspaceRoot)
      // C6（LF-3）：被删件指纹（文件形态删前现读 hash——对账「已删除」行的链上锚点；读失败 = 不带键禁伪造）
      let deletedSha256: string | undefined
      let deletedBytes: number | undefined
      if (!st.isDirectory()) {
        try {
          const raw = readFileSync(target)
          deletedSha256 = createHash('sha256').update(raw).digest('hex')
          deletedBytes = raw.length
        } catch { /* 删前读失败 = 指纹缺席（对账面该行只陈述删除事实） */ }
      }
      rmSync(target, st.isDirectory() ? { recursive: true } : {})
      return {
        ok: true,
        path: rawPath,
        ...(st.isDirectory() ? { recursive: true } : {}),
        ...(deletedSha256 ? { deletedSha256, deletedBytes } : {}),
        ...(backupRec ? { backup: backupRec } : {}),
      }
    },
  }
}

const ACTION_BY_TOOL: Record<string, FileAction> = { fs_read: 'read', fs_write: 'write', fs_delete: 'delete' }

/** 工具名 → 文件动作（authorize 分派用；未知工具不在文件安全面） */
export function fileActionOf(tool: string): FileAction | null {
  return ACTION_BY_TOOL[tool] ?? null
}

/** S3 工具集：三件套（文件安全面 + 自动备份接线）；插件/MCP 工具源 S4 接入位 */
export function builtinTools(workspaceRoot: string, fileSecurity?: FileSecurityEngine, backup?: BackupWiring, viewerStateDir?: string): HostToolDef[] {
  const tools = [fsReadTool(workspaceRoot, fileSecurity), fsWriteTool(workspaceRoot, fileSecurity, backup), fsDeleteTool(workspaceRoot, fileSecurity, backup)]
  if (viewerStateDir) tools.push(fileviewerGetViewTool(viewerStateDir))
  tools.push(todoWriteTool())
  return tools
}

/**
 * v0.20.0 · 待办清单工具面（todo_write——模型工作记忆，链即真值）
 *
 * 口径：
 *  - **全量覆写语义**：每次调用携带完整清单（链上最新 todo_write toolCall.args 即当前态）——
 *    渲染待办面板纯派生（todo-rows.ts），零新事实源零旁路存储；
 *  - **declaredSideEffect 'readonly'**：会话内待办态 = 模型工作记忆，零用户资产/网络/敏感目录
 *    触达（fileviewer_get_view / browser_shot 受管内部态同族口径）——readonly 策略面不藏；
 *    授权门放行见 session-handle authorize ⓪⁼ 分支（审计留痕，「为什么没问人」可答）；
 *  - **校验 fail-visible**：content 空白/超限、status 非枚举、条数超限 → CAR-E-DESKTOP 工具
 *    错误成对交回模型（工具错误是结果而非 turn 中断——US-5/D5 语义）；恰一项 in_progress
 *    为描述层引导不作硬校验（并行受阻场景合法，UI 徽标呈现真态）。
 */

export const TODO_ITEM_MAX_CHARS = 500
export const TODO_ITEM_MAX_COUNT = 100
export const TODO_STATUSES = ['pending', 'in_progress', 'done'] as const
export type TodoStatus = (typeof TODO_STATUSES)[number]

export interface TodoEntry {
  content: string
  status: TodoStatus
}

export function todoWriteTool(): HostToolDef {
  return {
    name: 'todo_write',
    declaredSideEffect: 'readonly',
    description:
      '维护当前任务的待办清单（每次调用全量覆写整个清单）。复杂多步任务先列计划再逐项推进：' +
      '恰一项 in_progress，开工改 in_progress，完成即改 done，过程中发现的新步骤随时补条。' +
      '把待办写完后必须继续执行当前项，不得以计划或进度说明代替实际交付；' +
      '有文件产出的任务，清单里加一条「交付物：<工作区相对路径>」声明最终交付物，并尽早写出初稿（自动续跑的续轮提示会按链上写入事实核对并催办）；' +
      '每完成一项立即更新状态，再主动开始下一项。只有全部完成、真正需要用户裁决或遇到不可绕过的外部阻塞时才结束。' +
      '简单一次性任务不必使用。参数：todos（数组，每项 {content, status}）。',
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          description: '完整待办清单（全量覆写——以本数组为准；空数组 = 清空待办）',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', description: '待办内容（一句话，动词开头）' },
              status: {
                type: 'string',
                enum: [...TODO_STATUSES],
                description: 'pending 未开始 / in_progress 进行中 / done 已完成',
              },
            },
            required: ['content', 'status'],
          },
        },
      },
      required: ['todos'],
    },
    run: async (args) => {
      const raw = args['todos']
      if (!Array.isArray(raw)) throw new Error('CAR-E-DESKTOP: todo_write 缺少 todos（数组——全量覆写语义）')
      if (raw.length > TODO_ITEM_MAX_COUNT) {
        throw new Error(`CAR-E-DESKTOP: todo_write 条数超限（${raw.length} > ${TODO_ITEM_MAX_COUNT}）`)
      }
      const todos: TodoEntry[] = raw.map((item, i) => {
        if (typeof item !== 'object' || item === null) {
          throw new Error(`CAR-E-DESKTOP: todo_write 第 ${i + 1} 项非对象`)
        }
        const rec = item as Record<string, unknown>
        const content = typeof rec['content'] === 'string' ? rec['content'].trim() : ''
        if (!content) throw new Error(`CAR-E-DESKTOP: todo_write 第 ${i + 1} 项 content 为空（string 必填）`)
        if (content.length > TODO_ITEM_MAX_CHARS) {
          throw new Error(`CAR-E-DESKTOP: todo_write 第 ${i + 1} 项 content 超限（${content.length} > ${TODO_ITEM_MAX_CHARS} 字符）`)
        }
        const status = rec['status']
        if (typeof status !== 'string' || !(TODO_STATUSES as readonly string[]).includes(status)) {
          throw new Error(`CAR-E-DESKTOP: todo_write 第 ${i + 1} 项 status 非法（${String(status)}——仅 pending/in_progress/done）`)
        }
        return { content, status: status as TodoStatus }
      })
      return {
        todos,
        counts: {
          total: todos.length,
          pending: todos.filter((t) => t.status === 'pending').length,
          inProgress: todos.filter((t) => t.status === 'in_progress').length,
          done: todos.filter((t) => t.status === 'done').length,
        },
      }
    },
  }
}

/**
 * v0.20.0 · 提问窗口工具面（ask_user——模型主动向用户结构化提问；ZCode AskUserQuestion
 * 全量形借鉴，2026-11-28 三裁决：无限等待 / 聊天流内联卡 / 全量形）
 *
 * 口径：
 *  - **全量形**：一次调用 1~4 问；每问 question + header 短徽标 + options 2~4 项（缺席 =
 *    纯自由输入问）+ multiSelect 开关 + 选项 preview 对比框（仅单选合法——互斥 fail-visible）；
 *    自由输入（其他）恒开，逐问必答后整卡提交；
 *  - **无限等待**（用户裁决）：挂起至用户作答，无超时——交互桌面主场景 = 用户在看，等待
 *    比猜更诚实；停止回合/会话关闭 = 兜底逃生（waiter 按 unanswered 收口——fail-visible
 *    交回模型，禁静默代答）；
 *  - **declaredSideEffect 'readonly'**：交互面零用户资产/网络/敏感目录触达（授权放行走
 *    session-handle authorize ⓪⁼ 分支——提问工具进人审门 = 循环自锁，结构性排除）；
 *  - **链即真值**：问题本体落 toolCall.args，作答落 toolResult.result——审计页问答对可查。
 */

export const ASK_QUESTION_MAX_COUNT = 4
export const ASK_QUESTION_MAX_CHARS = 500
export const ASK_HEADER_MAX_CHARS = 12
export const ASK_OPTION_MAX_COUNT = 4
export const ASK_OPTION_MIN_COUNT = 2
export const ASK_OPTION_LABEL_MAX_CHARS = 60
export const ASK_OPTION_DESC_MAX_CHARS = 500
export const ASK_PREVIEW_MAX_CHARS = 2000

/** 提问桥（session-handle 装配：waiter 挂起 + pending 推送 + respondQuestion 收答） */
export type AskUserBridge = (
  questions: AskQuestion[],
) => Promise<{ answered: boolean; aborted?: boolean; answers?: Array<{ question: string; header?: string; selected: string[]; other?: string; note?: string }> }>

export function askUserTool(bridge: AskUserBridge): HostToolDef {
  return {
    name: 'ask_user',
    declaredSideEffect: 'readonly',
    description:
      '向用户提出结构化问题（提问窗口——选项点击作答 + 自由输入恒开 + 逐问可附注）。' +
      '需要用户定夺才能继续时使用：方案取舍、需求澄清、不可逆操作前确认。' +
      '挂起等待用户作答（无超时）；停止回合 = 全部问题按未答收口。' +
      '参数：questions（1~4 问，每问 {question, header?, options?, multiSelect?}——options 2~4 项，' +
      '每项 {label, description, preview?}；preview 仅单选合法；自由输入恒开无需声明）。',
    parameters: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          description: '问题数组（1~4 问——每问独立作答区，整卡一次提交）',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string', description: '完整问题（以问号结尾——一句话说清要定夺什么）' },
              header: { type: 'string', description: '短标签徽标（≤12 字符，如「样式」「超时」）' },
              options: {
                type: 'array',
                description: '选项 2~4 项（缺席 = 纯自由输入问；用户始终可自由输入）',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', description: '选项短文案（1~5 词）' },
                    description: { type: 'string', description: '选项说明（一段话讲清含义/代价）' },
                    preview: { type: 'string', description: '可选预览（ASCII 示意/代码/配置——仅单选合法）' },
                  },
                  required: ['label', 'description'],
                },
              },
              multiSelect: { type: 'boolean', description: '允许多选（缺省 false——单选）' },
            },
            required: ['question'],
          },
        },
      },
      required: ['questions'],
    },
    run: async (args) => {
      const raw = args['questions']
      if (!Array.isArray(raw)) throw new Error('CAR-E-DESKTOP: ask_user 缺少 questions（数组 1~4 问）')
      if (raw.length < 1 || raw.length > ASK_QUESTION_MAX_COUNT) {
        throw new Error(`CAR-E-DESKTOP: ask_user 问题数越界（${raw.length}——仅支持 1~${ASK_QUESTION_MAX_COUNT} 问）`)
      }
      const questions: AskQuestion[] = raw.map((item, i) => {
        if (typeof item !== 'object' || item === null) throw new Error(`CAR-E-DESKTOP: ask_user 第 ${i + 1} 问非对象`)
        const rec = item as Record<string, unknown>
        const question = typeof rec['question'] === 'string' ? rec['question'].trim() : ''
        if (!question) throw new Error(`CAR-E-DESKTOP: ask_user 第 ${i + 1} 问 question 为空（string 必填）`)
        if (question.length > ASK_QUESTION_MAX_CHARS) {
          throw new Error(`CAR-E-DESKTOP: ask_user 第 ${i + 1} 问 question 超限（${question.length} > ${ASK_QUESTION_MAX_CHARS} 字符）`)
        }
        const header = typeof rec['header'] === 'string' ? rec['header'].trim() : ''
        if (header.length > ASK_HEADER_MAX_CHARS) {
          throw new Error(`CAR-E-DESKTOP: ask_user 第 ${i + 1} 问 header 超限（${header.length} > ${ASK_HEADER_MAX_CHARS} 字符）`)
        }
        const multiSelect = rec['multiSelect'] === true
        const rawOpts = rec['options']
        const options: AskQuestionOption[] = []
        if (rawOpts !== undefined) {
          if (!Array.isArray(rawOpts)) throw new Error(`CAR-E-DESKTOP: ask_user 第 ${i + 1} 问 options 非数组`)
          if (rawOpts.length < ASK_OPTION_MIN_COUNT || rawOpts.length > ASK_OPTION_MAX_COUNT) {
            throw new Error(`CAR-E-DESKTOP: ask_user 第 ${i + 1} 问选项数越界（${rawOpts.length}——须 ${ASK_OPTION_MIN_COUNT}~${ASK_OPTION_MAX_COUNT} 项；纯自由问请省略 options）`)
          }
          for (const [j, o] of rawOpts.entries()) {
            if (typeof o !== 'object' || o === null) throw new Error(`CAR-E-DESKTOP: ask_user 第 ${i + 1} 问第 ${j + 1} 选项非对象`)
            const or = o as Record<string, unknown>
            const label = typeof or['label'] === 'string' ? or['label'].trim() : ''
            if (!label) throw new Error(`CAR-E-DESKTOP: ask_user 第 ${i + 1} 问第 ${j + 1} 选项 label 为空`)
            if (label.length > ASK_OPTION_LABEL_MAX_CHARS) {
              throw new Error(`CAR-E-DESKTOP: ask_user 第 ${i + 1} 问第 ${j + 1} 选项 label 超限（${label.length} > ${ASK_OPTION_LABEL_MAX_CHARS} 字符）`)
            }
            const description = typeof or['description'] === 'string' ? or['description'].trim() : ''
            if (!description) throw new Error(`CAR-E-DESKTOP: ask_user 第 ${i + 1} 问第 ${j + 1} 选项 description 为空`)
            if (description.length > ASK_OPTION_DESC_MAX_CHARS) {
              throw new Error(`CAR-E-DESKTOP: ask_user 第 ${i + 1} 问第 ${j + 1} 选项 description 超限（${description.length} > ${ASK_OPTION_DESC_MAX_CHARS} 字符）`)
            }
            const preview = typeof or['preview'] === 'string' ? or['preview'] : undefined
            if (preview != null && preview.length > ASK_PREVIEW_MAX_CHARS) {
              throw new Error(`CAR-E-DESKTOP: ask_user 第 ${i + 1} 问第 ${j + 1} 选项 preview 超限（${preview.length} > ${ASK_PREVIEW_MAX_CHARS} 字符）`)
            }
            options.push({ label, description, ...(preview != null ? { preview } : {}) })
          }
        }
        if (multiSelect && options.some((o) => o.preview != null)) {
          throw new Error(`CAR-E-DESKTOP: ask_user 第 ${i + 1} 问 multiSelect 与 preview 互斥（预览对比框仅单选合法——禁猜测降级）`)
        }
        return { question, ...(header ? { header } : {}), options, ...(multiSelect ? { multiSelect: true } : {}) }
      })
      const r = await bridge(questions)
      if (!r.answered) {
        return { answered: false, reason: r.aborted === true ? 'turn-aborted（用户停止回合/会话关闭——问题未答）' : 'no-answer' }
      }
      return {
        answered: true,
        answers: r.answers ?? [],
      }
    },
  }
}

/**
 * Z-7 反向感知（0.12.0 / D-V12-2）：FileViewer 态读面——用户正在看的文件 + 选区 + 滚动位置。
 * 数据流 = 渲染层上报 → main 持态原子写 userData/viewer-state.json → 本工具读（文件交接形态，
 * host=utilityProcess 不能直调 main 的架构约束下 browser-target.json 同款）。
 * 缺文件/坏 JSON = `{ viewOpen: false }` 正常态降级（main 是唯一写者，半态由下次上报自愈——
 * 读面非写面，禁 fail-visible 误伤指代消解）；selectionText 过内核 redact（fs_read 同纪律——
 * 文件内容可能含密钥，链上/返回面只进脱敏形态）。
 */
export function fileviewerGetViewTool(userDataDir: string): HostToolDef {
  return {
    name: 'fileviewer_get_view',
    declaredSideEffect: 'readonly',
    description:
      '读取用户当前在文件查看器中打开的文件、可视滚动位置与选区文本（指代消解——「这个文件这里」）。' +
      '无查看器打开时返回 viewOpen:false。参数：无。',
    parameters: { type: 'object', properties: {} },
    run: async () => {
      const file = path.join(userDataDir, 'viewer-state.json')
      let raw: string | null = null
      try {
        raw = readFileSync(file, 'utf8')
      } catch {
        return { viewOpen: false } // 缺文件 = 无查看器态（正常态非错误）
      }
      let state: Record<string, unknown>
      try {
        state = JSON.parse(raw) as Record<string, unknown>
      } catch {
        return { viewOpen: false, note: 'viewer-state 坏 JSON 降级（main 唯一写者——下次上报自愈）' }
      }
      const out: Record<string, unknown> = { viewOpen: state['viewOpen'] === true }
      if (typeof state['path'] === 'string') out['path'] = state['path']
      if (typeof state['scrollPercent'] === 'number') out['scrollPercent'] = state['scrollPercent']
      if (typeof state['selectionText'] === 'string' && state['selectionText'].length) {
        const r = redact(state['selectionText'])
        out['selectionText'] = r.redacted
        out['selectionChars'] = state['selectionChars'] ?? r.redacted.length
        if (r.redactedCount > 0) out['redactedCount'] = r.redactedCount
      }
      if (typeof state['updatedAt'] === 'number') out['updatedAt'] = state['updatedAt']
      return out
    },
  }
}

// ── LX-5（随批 B）：knowledge_read——模型按需只读知识工具（非文件路径面） ──
//    口径：只认 kind（'wiki' | 'memory'）+ 白名单 id，**不接受 path / dir / workspaceId 参数**（多余 args 一律忽略，
//    绝不读任意磁盘）；工作区由宿主会话钉死（provider 闭包按 workspaceId + sessionId 装配）。run 内 redact() 承担脱敏；
//    授权门 ⓪⁼ 直判且实时读 knowledgeToolEnabled 开关（关 = 拒绝）。预算保护 fail-visible（目录过大显式标 listTruncated）。

/** 消费终止纪律句（description 与 id 命中返回文本尾同一行——单一常量同源） */
export const KNOWLEDGE_READ_DISCIPLINE_NOTE =
  '下一步：用上面给出的来源路径经 fs_read 回核当前代码（若列了未纳入 sources 的接口请自行搜索确认）；证据齐备即停止读取；未命中请向用户报告知识缺口，不要反复翻页或推断「没有影响」。'

/** 目录清单序列化字符上限（超限 = 截断清单 + listTruncated/totalAvailable 显式标注——禁静默截断） */
export const KNOWLEDGE_LIST_MAX_CHARS = 6000

export interface KnowledgeWikiCatalogItem {
  id: string
  title: string
  focus?: string
  chars: number
  trustTier: KnowledgeTrustTier
  stalePageCount: number | null
}

export interface KnowledgeWikiPageData {
  id: string
  title: string
  md: string
  /** 页正文完整 sha256（与 repoWikiGet 的 pages[].sha256 同源同算） */
  pageSha256: string
  trust: KnowledgeTrustInput
}

export interface KnowledgeMemoryCatalogItem {
  id: string
  type?: string
  description: string
  tags: string[]
  keywords: string[]
}

export interface KnowledgeMemoryEntryData {
  id: string
  text: string
  type?: string
  description?: string
  tags: string[]
  keywords: string[]
  updatedAt: number
}

/**
 * knowledge_read 数据面（service 闭包按 workspaceId + sessionId + memoryStore 装配——钉死当前工作区；
 * wiki 与 @页面引用 / 00 总览同源〔loadWikiPageOf / knowledgeTrustOf / primeWikiStale〕；memory 与白盒记忆同源）。
 */
export interface KnowledgeReadProvider {
  listWiki(): Promise<KnowledgeWikiCatalogItem[]>
  readWiki(id: string): Promise<KnowledgeWikiPageData | null>
  listMemory(): Promise<KnowledgeMemoryCatalogItem[]>
  readMemory(id: string): Promise<KnowledgeMemoryEntryData | null>
}

/**
 * 记忆索引行 description 口径（与内核 buildMemoryIndex 同口径：description 在位取之；缺席 fallback = 正文首行截断 ≤80 字符）。
 */
export function memoryEntryDescription(e: { description?: string; text: string }): string {
  const d = typeof e.description === 'string' ? e.description.trim() : ''
  if (d) return d
  const first = (e.text.split('\n')[0] ?? '').trim()
  return first.length > 80 ? first.slice(0, 80) : first
}

/** memory id 未命中候选（确定性零语义猜测：id 子串互含，或 tag/keyword（≥2 字符）与查询 id 子串互含——按传入序取前 5） */
export function memoryIdCandidates(entries: ReadonlyArray<KnowledgeMemoryCatalogItem>, queryId: string): string[] {
  const q = queryId.trim().toLowerCase()
  if (!q) return []
  const out: string[] = []
  for (const e of entries) {
    const id = e.id.toLowerCase()
    let hit = id.includes(q) || (id.length >= 3 && q.includes(id))
    if (!hit) {
      for (const key of [...e.tags, ...e.keywords]) {
        const k = key.trim().toLowerCase()
        if (k.length < 2) continue
        if (k.includes(q) || q.includes(k)) {
          hit = true
          break
        }
      }
    }
    if (hit) out.push(e.id)
    if (out.length >= 5) break
  }
  return out
}

/** 目录清单预算保护：超限 → 前缀截断并显式 listTruncated / totalAvailable / hint（禁静默截断） */
function boundedKnowledgeCatalog(full: { kind: 'wiki' | 'memory'; count: number; pages?: unknown[]; entries?: unknown[] }): Record<string, unknown> {
  const key = full.kind === 'wiki' ? 'pages' : 'entries'
  const items = (full[key] ?? []) as unknown[]
  if (JSON.stringify(full).length <= KNOWLEDGE_LIST_MAX_CHARS) return full as unknown as Record<string, unknown>
  const build = (n: number): Record<string, unknown> => ({
    ...full,
    [key]: items.slice(0, n),
    listTruncated: true,
    totalAvailable: items.length,
    hint: '目录过大已截断（listTruncated）——用更具体的方向或直接给 id 查询',
  })
  let keep = items.length
  while (keep > 0 && JSON.stringify(build(keep)).length > KNOWLEDGE_LIST_MAX_CHARS) keep--
  return build(keep)
}

/**
 * LX-5：knowledge_read——模型按需只读工作区知识（RepoWiki 文档页 / 工作区白盒记忆）。
 * 行为契约：
 *  - kind 非 'wiki' | 'memory' → 抛 CAR-E-DESKTOP 工具错误；
 *  - id 缺省 = 紧凑目录清单（wiki：id/title/focus/chars/trustTier/stalePageCount；memory：id/type/description/tags/keywords）；
 *  - id 命中 wiki = LX-4 同一 buildKnowledgeProvenanceHeader 状态头 + 正文（截断上限 REPO_WIKI_PAGE_REF_CAP）+ 尾注纪律行；
 *  - 未命中 = 显式工具错误（fail-visible——memory 附最多 5 个确定性候选 id，不语义猜测、不静默）；
 *  - 正文一律过内核 redact()（redactedCount>0 如实带出）。
 */
export function knowledgeReadTool(provider: KnowledgeReadProvider): HostToolDef {
  return {
    name: 'knowledge_read',
    declaredSideEffect: 'readonly',
    description:
      '按需只读工作区知识（受管读面，非文件路径——工作区由宿主钉死，不接受 path/dir/workspaceId 参数）。' +
      'kind=wiki 查 RepoWiki 仓库文档页（id 缺省返回紧凑目录清单，含每页信任级与滞后计数）；kind=memory 查工作区白盒记忆条目（id 缺省返回条目目录）。' +
      '先看目录再按 id 取正文；正文已脱敏并带知识状态头（新鲜度/核验级）。' +
      KNOWLEDGE_READ_DISCIPLINE_NOTE,
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['wiki', 'memory'], description: 'wiki=仓库文档页；memory=工作区白盒记忆' },
        id: { type: 'string', description: '可选：条目/页面 id。缺省时返回紧凑目录清单（先看目录再按 id 取正文）' },
      },
      required: ['kind'],
    },
    run: async (args) => {
      // 只读 args['kind'] / args['id']——其余键（path / dir / workspaceId 等）一律忽略
      const rawKind = args['kind']
      if (rawKind !== 'wiki' && rawKind !== 'memory') {
        throw new Error(`CAR-E-DESKTOP: knowledge_read kind 非法（${String(rawKind)}）——仅支持 wiki / memory`)
      }
      const kind: 'wiki' | 'memory' = rawKind
      const rawId = args['id']
      const id = typeof rawId === 'string' ? rawId.trim() : ''
      if (!id) {
        if (kind === 'wiki') {
          const pages = await provider.listWiki()
          return boundedKnowledgeCatalog({
            kind: 'wiki',
            count: pages.length,
            pages: pages.map((p) => ({
              id: p.id,
              title: p.title,
              ...(p.focus ? { focus: p.focus } : {}),
              chars: p.chars,
              trustTier: p.trustTier,
              stalePageCount: p.stalePageCount,
            })),
          })
        }
        const entries = await provider.listMemory()
        return boundedKnowledgeCatalog({
          kind: 'memory',
          count: entries.length,
          entries: entries.map((e) => ({
            id: e.id,
            ...(e.type ? { type: e.type } : {}),
            description: e.description,
            tags: e.tags,
            keywords: e.keywords,
          })),
        })
      }
      if (kind === 'wiki') {
        const page = await provider.readWiki(id)
        if (!page) throw new Error(`CAR-E-DESKTOP: knowledge_read 未命中——RepoWiki 页面不存在或未生成（${id}）`)
        const body = truncateHead(page.md.trim(), REPO_WIKI_PAGE_REF_CAP)
        const full = `${buildKnowledgeProvenanceHeader(page.trust)}\n\n${body.text}`
        const red = redact(full)
        return {
          kind: 'wiki',
          id: page.id,
          title: page.title,
          pageSha256: page.pageSha256,
          trustTier: trustTierOf(page.trust),
          text: `${red.redacted}\n\n${KNOWLEDGE_READ_DISCIPLINE_NOTE}`,
          ...(body.truncated ? { truncated: true } : {}),
          ...(red.redactedCount > 0 ? { redactedCount: red.redactedCount } : {}),
        }
      }
      const entry = await provider.readMemory(id)
      if (!entry) {
        const all = await provider.listMemory()
        const cands = memoryIdCandidates(all, id)
        throw new Error(
          `CAR-E-DESKTOP: knowledge_read 未命中——记忆条目不存在（${id}）${cands.length ? `；相近候选 id：${cands.join('、')}` : ''}`,
        )
      }
      const red = redact(entry.text)
      return {
        kind: 'memory',
        id: entry.id,
        ...(entry.type ? { type: entry.type } : {}),
        text: `${red.redacted}\n\n${KNOWLEDGE_READ_DISCIPLINE_NOTE}`,
        tags: entry.tags,
        keywords: entry.keywords,
        updatedAt: entry.updatedAt,
        trust: '用户白盒记忆',
        ...(red.redactedCount > 0 ? { redactedCount: red.redactedCount } : {}),
      }
    },
  }
}
