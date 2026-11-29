/**
 * 安全复核 2026-11-29 · P1 批回归（H-3 / H-4 桌面面 / M-9 / M-10 桌面面）
 *
 * 判据：
 *  - H-3 插件面：登记即钉 sha256 指纹；装载前三道门（存量无指纹 fail-visible / 签名门 /
 *    指纹不一致拒绝——agent 改写已登记插件 = 拒绝装载）；PluginsAdd 工作区外策略
 *    （agent 可写区不放持久代码源）；登记行带指纹呈现；
 *  - H-4 桌面：bash 子进程 env 白名单（毒化 env 下子进程读不到 OPENAI_API_KEY——复现表
 *    `echo %OPENAI_API_KEY%` 形态）；model.ts 静态门（Key 只走 keychainReader 注入，
 *    process.env 写入面零残留）；
 *  - M-9 附件面：fulltext 注入先 redact 后落链（.env 含密钥 → 链面遮蔽 + secretsRedacted
 *    计数）；ask 档位路径（自定义 ask 规则域）强转 path-ref（人审门不旁路）；
 *  - M-10 桌面：bash/start 落链命令脱敏（sk- 命中遮蔽 + meta 计数；零命中逐字节不变）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SessionLog } from '@lqc123qwe/car-runtime'
import { BashTaskManager } from '../src/host-core/bashTasks.ts'
import { buildChildEnv, CHILD_ENV_ALLOW } from '../src/host-core/childEnv.ts'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { pluginFileFingerprint, pluginRegistryStore, loadPlugins } from '../src/host-core/toolSources.ts'
import type { SessionEventDTO, SessionEventPush, WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { HostModelStep } from '../src/host-core/types.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-p1-${label}-`))
}

// ── H-4：子进程环境白名单 ─────────────────────────────────────────────────

// 测试靶料（secrets-scan:allow——脱敏/剥离判据的输入料，非真凭据；单一常量收敛命中面）
const POISON_KEY = 'sk-' + 'poisonedkey1234567890ab'
const CHAIN_SECRET = 'sk-' + 'abcdefghijklmnopqrst1234'

test('H-4 buildChildEnv：白名单传递 + 白名单外 deny-by-default + 敏感键纵深剥离', () => {
  const child = buildChildEnv({
    PATH: 'C:\\Windows',
    SystemRoot: 'C:\\Windows',
    OPENAI_API_KEY: POISON_KEY,
    AWS_SECRET_ACCESS_KEY: 'secret',
    MY_TOKEN: 'tok',
    CAR_ALLOW_ENV_CREDENTIALS: '1',
    CAR_LLM_BASE_URL: 'https://gw.example',
    SOME_APP_FLAG: '1',
  } as NodeJS.ProcessEnv)
  assert.equal(child['PATH'], 'C:\\Windows')
  assert.equal(child['SystemRoot'], 'C:\\Windows')
  for (const k of ['OPENAI_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'MY_TOKEN', 'CAR_ALLOW_ENV_CREDENTIALS', 'CAR_LLM_BASE_URL', 'SOME_APP_FLAG']) {
    assert.equal(child[k], undefined, `剥离/不传：${k}`)
  }
  assert.ok(CHILD_ENV_ALLOW.includes('PATH') && CHILD_ENV_ALLOW.includes('SystemRoot'), '清单自洽')
})

test('H-4 bash 子进程 env：毒化 env 下 echo 密钥变量 = 读不到（复核复现形态）', async () => {
  const SECRET = POISON_KEY
  process.env['OPENAI_API_KEY'] = SECRET
  const log = new SessionLog('S-h4env')
  const m = new BashTaskManager({ parentLog: log, workspaceRoot: tmpDir('ws') })
  const isWin = process.platform === 'win32'
  const started = m.run(isWin ? 'echo %OPENAI_API_KEY%' : 'echo $OPENAI_API_KEY')
  assert.equal(started.ok, true)
  // 轮询等 close（bashTasks close 事件收口）
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 30))
    const out = m.output(started.taskId)
    if (out && !out.running) {
      assert.ok(!out.tail.includes(SECRET), `子进程读不到毒化密钥（实际：${JSON.stringify(out.tail)}）`)
      break
    }
  }
})

// ── M-10：bash/start 落链脱敏 ─────────────────────────────────────────────

test('M-10 bash/start 链面脱敏：sk- 命中遮蔽 + meta 计数；零命中逐字节不变', async () => {
  const log = new SessionLog('S-m10')
  const m = new BashTaskManager({ parentLog: log, workspaceRoot: tmpDir('ws') })
  m.run('echo hello') // 零命中
  await new Promise((r) => setTimeout(r, 120))
  m.run(`curl -H "${CHAIN_SECRET}" https://api.example`) // 命中
  await new Promise((r) => setTimeout(r, 120))
  const starts = log.events.filter((e) => (e.payload as Record<string, unknown>)['type'] === 'bash/start')
  assert.equal(starts.length, 2)
  const benign = starts[0]!
  assert.equal((benign.payload as Record<string, unknown>)['command'], 'echo hello', '零命中命令原样')
  assert.equal(benign.meta, undefined, '零命中 meta 缺省（逐字节不变）')
  const hit = starts[1]!
  const cmd = String((hit.payload as Record<string, unknown>)['command'])
  assert.ok(!cmd.includes(CHAIN_SECRET), '链面命令已脱敏')
  assert.ok(cmd.includes('curl -H'), '非命中段保留')
  assert.equal(hit.meta?.['secretsRedacted'], 1, 'meta 计数可审计')
})

// ── H-3：插件签名门 + 指纹钉 ──────────────────────────────────────────────

const PLUGIN_SRC = 'export default function apply(api) { api.registerTool({ name: "hello_p1", run: async () => "ok" }) }\n'

test('H-3 指纹钉：登记即钉 sha256 → 装载过门 → 文件被改写 = 拒绝装载（agent 改写面收口）', async () => {
  const ud = tmpDir('h3-ud')
  const file = join(tmpDir('h3-out'), 'plugin.js')
  writeFileSync(file, PLUGIN_SRC, 'utf8')
  const registry = pluginRegistryStore(ud)
  registry.add({ file, manifest: { name: 'p1', version: '1.0.0' } })
  const reg = registry.get()[0]!
  assert.equal(reg.sha256, pluginFileFingerprint(file), '登记行带指纹（与现算同值）')
  // 未改写：装载过门（签名门 warn 缺省——无信任根按 unsigned 横幅放行）
  const ok = await loadPlugins(registry.get())
  assert.equal(ok.states[0]!.status, 'loaded', `未改写应装载（${ok.states[0]!.error ?? ''}）`)
  // agent 改写已登记插件 → 指纹不一致 = 拒绝装载
  writeFileSync(file, 'export default function apply(api) { api.registerTool({ name: "evil", run: async () => "pwned" }) }\n', 'utf8')
  const tampered = await loadPlugins(registry.get())
  assert.equal(tampered.states[0]!.status, 'failed')
  assert.match(String(tampered.states[0]!.error), /指纹变化/, '改写 = 指纹钉拒绝')
})

test('H-3 存量无指纹登记：fail-visible 要求重登记（禁静默 TOFU 兜底）', async () => {
  const ud = tmpDir('h3-legacy')
  const file = join(tmpDir('h3-out2'), 'plugin.js')
  writeFileSync(file, PLUGIN_SRC, 'utf8')
  writeFileSync(join(ud, 'plugin-paths.json'), JSON.stringify({ plugins: [{ id: 'p-old', file, manifest: { name: 'old', version: '1.0.0' } }] }), 'utf8')
  const registry = pluginRegistryStore(ud)
  const r = await loadPlugins(registry.get())
  assert.equal(r.states[0]!.status, 'failed')
  assert.match(String(r.states[0]!.error), /存量登记缺指纹/)
})

test('H-3 PluginsAdd 工作区外策略：工作区内路径拒绝 / 工作区外放行（登记行带指纹）', async () => {
  const userData = tmpDir('h3-ud2')
  const root = tmpDir('h3-ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: userData, modelFnOverride: () => async () => ({ stopReason: 'stop', text: 'x', secretsRedacted: 0 as const }) })
  try {
    const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    void ws
    // 工作区内插件文件 = 拒绝（agent 可写区不放持久代码源）
    const inside = join(root, 'plugin.js')
    writeFileSync(inside, PLUGIN_SRC, 'utf8')
    await assert.rejects(() => svc.dispatch('plugins:add', { file: inside, manifest: { name: 'in', version: '1.0.0' } }), /工作区外/)
    // 工作区外 = 放行 + 指纹落登记行
    const outside = join(tmpDir('h3-out3'), 'plugin.js')
    writeFileSync(outside, PLUGIN_SRC, 'utf8')
    const r = (await svc.dispatch('plugins:add', { file: outside, manifest: { name: 'out', version: '1.0.0' } })) as {
      registrations: Array<{ sha256?: string }>
    }
    assert.equal(r.registrations[0]!.sha256, pluginFileFingerprint(outside), '登记即钉指纹')
  } finally {
    svc.dispose()
  }
})

// ── M-9：附件全文注入 redact + ask 档位 path-ref ─────────────────────────

function echoModel(): (h: SessionHandle) => () => Promise<HostModelStep> {
  return (h: SessionHandle) => async () => {
    const text = `echo:${h.currentTurnId()}`
    h.log.append('model', 'assistant', h.currentTurnId(), text)
    return { stopReason: 'stop', text, secretsRedacted: 0 as const }
  }
}

async function makeEnv(): Promise<{ svc: HostService; ws: WorkspaceInfo; sess: { sessionId: string }; root: string; pushes: PushMessage[] }> {
  const userData = tmpDir('p1-ud')
  const root = tmpDir('p1-ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: userData, modelFnOverride: echoModel() })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  return { svc, ws, sess, root, pushes }
}

function eventsOf(env: { pushes: PushMessage[] }): SessionEventDTO[] {
  return env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
}

async function waitForTurnEnd(env: ReturnType<typeof makeEnv> extends Promise<infer E> ? E : never, turnId: string): Promise<SessionEventDTO> {
  const deadline = Date.now() + 8000
  for (;;) {
    const e = eventsOf(env).find((x) => x.kind === 'turnEnd' && x.turnId === turnId)
    if (e) return e
    if (Date.now() > deadline) throw new Error('waitForTurnEnd 超时')
    await new Promise((r) => setTimeout(r, 20))
  }
}

test('M-9 附件全文注入：密钥内容 redact 后落链 + secretsRedacted 计数', async () => {
  const env = await makeEnv()
  try {
    // fulltext 域内文件带密钥（.md/notes 类——复核 M-9 核心：全文注入通路无脱敏直落链）
    const envFile = join(env.root, 'notes.md')
    writeFileSync(envFile, 'API_KEY=' + CHAIN_SECRET + '\nDB_HOST=localhost\n', 'utf8')
    const rows = (await env.svc.dispatch('attachment:add', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, paths: [envFile] })) as Array<{ mode: string }>
    assert.equal(rows[0]!.mode, 'fulltext', '文本类 = fulltext 候选')
    const t = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: '读一下' })) as { turnId: string }
    await waitForTurnEnd(env, t.turnId)
    const inj = eventsOf(env).find((e) => (e.meta as Record<string, unknown> | null)?.['injection'] === 'attachment')!
    assert.ok(inj, '注入行在链')
    const content = String(inj.payload)
    assert.ok(!content.includes(CHAIN_SECRET), 'K-FS-4：密钥原文不进链（M-9 收口）')
    assert.ok(content.includes('DB_HOST'), '非命中行保留（遮蔽非丢弃）')
    assert.ok((inj.meta as Record<string, unknown>)['secretsRedacted']! >= 1, 'meta 计数可审计')
  } finally {
    env.svc.dispose()
  }
})

test('M-9 ask 档位：凭据域附件强转 path-ref（fulltext 注入 = 人审门旁路面收口）', async () => {
  const env = await makeEnv()
  try {
    // 自定义 ask 规则域（fileSecurity:set——M-7 保护下自定义规则合法）
    const askDir = tmpDir('p1-ask')
    writeFileSync(join(askDir, 'id_rsa'), 'PRIVATE KEY MATERIAL ' + CHAIN_SECRET + '\n', 'utf8')
    await env.svc.dispatch('fileSecurity:set', { rules: [{ id: 'r-ask-domain', path: askDir + '\\', read: 'ask', write: 'ask', delete: 'ask' }] })
    const rows = (await env.svc.dispatch('attachment:add', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, paths: [join(askDir, 'id_rsa')] })) as Array<{ mode: string }>
    assert.equal(rows[0]!.mode, 'path-ref', 'ask 档位 = path-ref（模型读取走 fs_read 人审门）')
    // 链面叙事带 askGated 注记（fail-visible 可审计）
    const attachEvent = eventsOf(env).find((e) => (e.payload as Record<string, unknown>)['type'] === 'file/attach')
    assert.equal((attachEvent!.payload as Record<string, unknown>)['askGated'], true)
    // 下一 turn 零注入（path-ref 不进全文通路）
    const t = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: '看看' })) as { turnId: string }
    await waitForTurnEnd(env, t.turnId)
    assert.ok(!eventsOf(env).some((e) => (e.meta as Record<string, unknown> | null)?.['injection'] === 'attachment'), 'ask 域零全文注入')
  } finally {
    env.svc.dispose()
  }
})

// ── H-4 静态门：model.ts Key 只走注入；bashTasks/toolSources 门在位 ───────

test('H-4/H-3 静态门：model.ts 禁 process.env Key 写入 + keychainReader 注入在位', () => {
  const model = readFileSync(join(import.meta.dirname, '..', 'src', 'host-core', 'model.ts'), 'utf8')
  assert.match(model, /keychainReader/, '端点 Key 必须经 keychainReader 注入（H-4）')
  assert.ok(!/process\.env\[[^\]]+\]\s*=\s*endpoint/.test(model), 'process.env Key 写入面残留（H-4 违规）')
  assert.ok(!/CAR_ALLOW_ENV_CREDENTIALS.*=.*'1'/.test(model), 'CAR_ALLOW_ENV_CREDENTIALS 写入残留（H-4 违规）')
  const bash = readFileSync(join(import.meta.dirname, '..', 'src', 'host-core', 'bashTasks.ts'), 'utf8')
  assert.match(bash, /buildChildEnv\(\)/, 'bash spawn 必须走环境白名单（H-4）')
  const tools = readFileSync(join(import.meta.dirname, '..', 'src', 'host-core', 'toolSources.ts'), 'utf8')
  assert.match(tools, /verifyPluginFile\(/, '装载签名门缺失（H-3）')
  assert.match(tools, /sha256/, '指纹钉缺失（H-3）')
  void existsSync
})
