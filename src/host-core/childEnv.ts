/**
 * H-4（安全复核 2026-11-29 P1）· 子进程环境白名单（桌面侧——bashTasks spawn 消费）
 *
 * 口径：
 *  - bash_run 子进程 = 模型驱动命令的直接执行体——process.env 整继承即「端点 Key 出进程
 *    边界」红线的打开面（复核 H-4 实锤：`echo %OPENAI_API_KEY%` 即外泄）；改白名单传递；
 *  - 白名单 + 敏感键剥离清单 = 内核 src/security/childEnv.ts 同一口径（桌面禁深路径 import
 *    内核内部件——本文件为桌面独立实现，两清单人工保持一致；内核侧覆盖 stdio/sandbox/worker）；
 *  - 纯函数零 I/O（commandSecurity.ts 同分层纪律，node:test 可测）。
 */

/** 子进程环境白名单（系统级启动所需；业务/机密键一律不传） */
export const CHILD_ENV_ALLOW: readonly string[] = [
  'PATH', 'SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT',
  'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH',
  'LANG', 'LC_ALL', 'TZ', 'WINDIR', 'PROGRAMFILES', 'COMMONPROGRAMFILES',
]

/** 敏感键名剥离模式（纵深——白名单误收也不出边界） */
const SECRET_KEY_STRIP = /(_API_KEY|_TOKEN|_SECRET|_PASSWORD|_PASSWD|AWS_|CAR_LLM_|CAR_ALLOW_ENV_CREDENTIALS|CAR_TRUST_ROOT)/i

export function buildChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const key of CHILD_ENV_ALLOW) {
    const v = env[key]
    if (v !== undefined) out[key] = v
  }
  for (const [key, v] of Object.entries(out)) {
    if (SECRET_KEY_STRIP.test(key)) delete out[key]
  }
  return out
}
