// CAR Desktop e2e · 夹具构建（每次 run 全新 env 目录：ws / ws2 / userData）
// 沿用批 C 终验夹具口径：真实哈希链会话（内核 SessionFileStore + SessionLog），桌面可直接打开。
//   ws/S-main（30 回合 > CHAT_WINDOW_TURNS=20 → 前 10 回合在窗口外）
//     - 回合 2 的 fs_read 结果含 NEEDLE-OLD-2（窗口外 → 查找必须先扩窗）
//     - 回合 3 / 25 = 同回合 3 张连续工具卡（成组），第二张结果含 NEEDLE-GROUP-{t}
//     - 回合 26 思考块含 NEEDLE-THINK-26（不在查找域）
//     - 回合 1 user 文本 >24 字（问题地图摘要截断 …）
//   ws/S-other（2 回合）· ws2/S-main（2 回合，同 sid 异工作区——草稿隔离）
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { SessionFileStore, SessionLog } from '@lqc123qwe/car-runtime'

const filler = '这一行是填充文本，用来把工具结果撑过折叠阈值。'.repeat(24)
const md = (t, tag) =>
  `### 第 ${t} 回合小结（${tag}）\n\n已读取 \`src/mod${t}.ts\` 并核对 **导出面**：\n\n- 条目一\n- 条目二\n\n\`\`\`ts\nexport const value${t} = ${t}\n\`\`\`\n\n| 列 A | 列 B |\n|---|---|\n| ${t} | ok |\n\n结论 ${t}：一切正常。`

function buildChain(dir, sid, title, o) {
  const sdir = join(dir, '.car', 'sessions')
  mkdirSync(sdir, { recursive: true })
  const store = new SessionFileStore(join(sdir, `${sid}.jsonl`))
  const log = new SessionLog(sid)
  log.attachSink((line) => store.append(line))
  log.append('runtime', 'system', 'session', o.parentSessionId
    ? { type: 'session-start', workspaceId: 'fixture', parentSessionId: o.parentSessionId }
    : { type: 'session-start', workspaceId: 'fixture' })
  for (let t = 1; t <= o.turns; t++) {
    const id = `T${t}`
    log.append('user', 'user', id, o.userText(t))
    log.append('runtime', 'system', id, { type: 'turn/dispatch', turnId: id })
    log.append('runtime', 'usage', id, { model: 'mock', adapterId: 'openai', input: 800 + t, output: 120, cacheRead: 0, cacheCreation: 0, providerRaw: null })
    log.append('model', 'thinking', id, o.thinkNeedleTurn === t ? `思考：NEEDLE-THINK-${t} 只在思考块里，不该被查找命中。` : `思考第一块：先确认文件路径与读取范围（回合 ${t}）。`, { blockIndex: 0 })
    log.append('model', 'thinking', id, `思考第二块：读取后按导出面逐项核对。`, { blockIndex: 1 })
    if ((o.groupTurns ?? []).includes(t)) {
      for (const [i, f] of ['g1.txt', 'g2.txt', 'g3.txt'].entries()) {
        const cid = `call_${t}_g${i}`
        log.append('model', 'toolCall', id, { id: cid, tool: 'fs_read', args: { path: `src/group/${f}` } })
        log.append('plugin', 'toolResult', id, { id: cid, result: { path: `src/group/${f}`, bytes: 2048, truncated: false, content: `${filler}${i === 1 ? `NEEDLE-GROUP-${t}` : ''}# ${t}` } })
      }
    } else if (o.policyAuthz) {
      // 哨兵夹具（§7-1 盲区）：默认策略下逐卡落「授权决策 APPROVED（policy）」叙事行——真实会话的分组触发条件
      for (const [i, f] of ['p1.txt', 'p2.txt', 'p3.txt'].entries()) {
        const cid = `call_${t}_p${i}`
        log.append('model', 'toolCall', id, { id: cid, tool: 'fs_read', args: { path: `src/policy/${f}` } })
        log.append('plugin', 'toolResult', id, { id: cid, result: { path: `src/policy/${f}`, bytes: 1024, truncated: false, content: `${filler}# policy ${i}` } })
        log.append('runtime', 'turnEnd', `authz:S-sentinel:tool:fs_read:${cid}`, { decision: 'APPROVED', decidedBy: 'policy' })
      }
    } else if (o.dock) {
      // 布局哨兵夹具：todo_write 三态待办 + 已收口 bash 任务（待办/状态面板折叠头 + 展开明细用）
      const cTodo = `call_${t}_todo`
      log.append('model', 'toolCall', id, {
        id: cTodo,
        tool: 'todo_write',
        args: {
          todos: [
            { content: '读取输入区布局与样式', status: 'done' },
            { content: '核对附件条与待办/状态面板层级', status: 'in_progress' },
            { content: '跑 e2e 与四门复核', status: 'pending' },
          ],
        },
      })
      log.append('plugin', 'toolResult', id, { id: cTodo, result: { ok: true } })
      const cBash = `call_${t}_dbash`
      log.append('model', 'toolCall', id, { id: cBash, tool: 'bash_run', args: { command: 'npm run e2e' } })
      log.append('plugin', 'toolResult', id, { id: cBash, result: { ok: true, taskId: 'bash_dock_1', state: 'running', note: '后台任务已启动（bash/start 落链）' } })
      log.append('runtime', 'system', id, { type: 'bash/start', taskId: 'bash_dock_1', command: 'npm run e2e' })
      log.append('runtime', 'system', id, { type: 'bash/exit', taskId: 'bash_dock_1', exitCode: 0 })
    } else if (o.produced) {
      // 会话产出夹具：fs_write 成功 4 个（含草稿类路径）+ 失败 1 + 写后删 1（产出区文件条 / 多块展示断言用；
      // 文件实体在 prepareEnv 里落盘——file:preview 读工作区真文件）
      const files = t === 1
        ? [['docs/summary.md', 'PROD-MD'], ['out/report.csv', 'PROD-CSV']]
        : [['.tmp_scratch.py', 'PROD-PY'], ['out/notes.txt', 'PROD-DEL'], ['docs/fail.md', 'PROD-FAIL']]
      for (const [p, tag] of files) {
        const cid = `call_${t}_${tag}`
        log.append('model', 'toolCall', id, { id: cid, tool: 'fs_write', args: { path: p } })
        if (tag === 'PROD-FAIL') log.append('plugin', 'toolResult', id, { id: cid, result: { ok: false, error: 'ENOSPC: no space left on device' } })
        else log.append('plugin', 'toolResult', id, { id: cid, result: { ok: true, path: p, bytes: 128 + t, sha256: createHash('sha256').update(tag).digest('hex') } })
      }
      if (t === 2) {
        const cDel = 'call_2_del'
        log.append('model', 'toolCall', id, { id: cDel, tool: 'fs_delete', args: { path: 'out/notes.txt' } })
        log.append('plugin', 'toolResult', id, { id: cDel, result: { ok: true, path: 'out/notes.txt', deletedSha256: 'x', deletedBytes: 10 } })
      }
    } else if (o.diff) {
      // 批 E 夹具：逐回合的文件变更（fs_write / fs_delete 成功——args.content = 写后全文；结果带 sha256 与写前备份件指针）
      for (const c of o.diff[t - 1] ?? []) {
        log.append('model', 'toolCall', id, { id: c.id, tool: c.tool, args: c.args })
        log.append('plugin', 'toolResult', id, { id: c.id, result: c.result })
      }
    } else {
      const cidA = `call_${t}_a`
      log.append('model', 'toolCall', id, { id: cidA, tool: 'fs_read', args: { path: `src/mod${t}.ts` } })
      log.append('plugin', 'toolResult', id, { id: cidA, result: { path: `src/mod${t}.ts`, bytes: 1536 + t, truncated: false, content: `${filler}${o.needleOldTurn === t ? `NEEDLE-OLD-${t}` : ''}# ${t}` } })
      const cidB = `call_${t}_b`
      log.append('model', 'toolCall', id, { id: cidB, tool: 'bash_run', args: { command: `dir /b src\\mod${t}.ts` } })
      log.append('plugin', 'toolResult', id, { id: cidB, result: { ok: true, taskId: `bash_${t}`, state: 'running', note: '后台任务已启动（bash/start 落链）' } })
    }
    log.append('runtime', 'usage', id, { model: 'mock', adapterId: 'openai', input: 900 + t, output: 240, cacheRead: 0, cacheCreation: 0, providerRaw: null })
    log.append('model', 'assistant', id, md(t, o.tag))
    log.append('runtime', 'turnEnd', id, null, { reason: 'completed', usage: { input: 900 + t, output: 240, cacheRead: 0, cacheCreation: 0 } })
  }
  store.close()
  const idxPath = join(dir, '.car', 'session-index.json')
  let idx = { version: 1, sessions: {} }
  try { idx = JSON.parse(readFileSync(idxPath, 'utf8')) } catch { /* 首次建账 */ }
  // noTitle = 索引无标题（批 D 自动标题夹具：标题由首条 user 消息派生）
  if (!o.noTitle) idx.sessions[sid] = { title }
  writeFileSync(idxPath, JSON.stringify(idx, null, 2), 'utf8')
  return { events: log.events.length, brokenAt: SessionLog.fromEvents(sid, log.events).verifyChain() }
}

/**
 * 建 env（幂等重建）：ws / ws2 / userData + 夹具文件 + 链会话 + workspaces.json。
 * @param {{ envDir: string, mockBaseUrl: string }} opts mockBaseUrl 形如 http://127.0.0.1:<port>/v1
 */
export function prepareEnv({ envDir, mockBaseUrl }) {
  const ENV = resolve(envDir)
  const ws = join(ENV, 'ws')
  const ws2 = join(ENV, 'ws2')
  const userData = join(ENV, 'userData')
  for (const d of [ws, ws2, userData]) {
    if (existsSync(d)) rmSync(d, { recursive: true, force: true })
    mkdirSync(d, { recursive: true })
  }
  mkdirSync(join(ws, '.car', 'sessions'), { recursive: true })
  mkdirSync(join(ws2, '.car', 'sessions'), { recursive: true })

  const line = '这一行是填充文本，用来把工具结果撑过折叠阈值（600 字符 / 12 行）。\n'
  for (const [name, n] of [['a.txt', 30], ['b.txt', 45], ['c.txt', 60], ['think.txt', 3]]) {
    writeFileSync(join(ws, name), `${name}\n` + line.repeat(n), 'utf8')
  }
  const CFG = `export default { llm: { baseUrl: '${mockBaseUrl}', model: 'mock' } }\n`
  writeFileSync(join(ws, 'car.config.ts'), CFG, 'utf8')
  writeFileSync(join(ws2, 'car.config.ts'), CFG, 'utf8')

  // 拖拽 / 粘贴夹具（附件必须落在工作区内）
  writeFileSync(join(ws, 'drop-a.txt'), 'DROP-A：全文注入夹具（文本类 ≤200KB）。\n'.repeat(6), 'utf8')
  writeFileSync(join(ws, 'drop-big.bin'), Buffer.alloc(300 * 1024, 7))
  // 会话产出夹具文件（S-prod 的 fs_write 落盘实体——产出区预览读这些真文件：md 渲染 / CSV 表格 / 等宽原文）
  mkdirSync(join(ws, 'docs'), { recursive: true })
  mkdirSync(join(ws, 'out'), { recursive: true })
  writeFileSync(join(ws, 'docs', 'summary.md'), '# 产出小结\n\n## 要点\n\n- 读取了 3 个模块\n- 核对了导出面\n\n| 列 A | 列 B |\n|---|---|\n| 1 | ok |\n', 'utf8')
  writeFileSync(join(ws, 'out', 'report.csv'), 'date,amount\n2026-01-01,100\n2026-01-02,200\n', 'utf8')
  writeFileSync(join(ws, '.tmp_scratch.py'), 'print("scratch")\n', 'utf8')

  const info = (p) => {
    const abs = resolve(p)
    return { id: createHash('sha256').update(abs).digest('hex').slice(0, 8), name: posixBasename(abs), path: abs, configPath: join(abs, 'car.config.ts'), configError: null }
  }
  const w1 = info(ws)
  const w2 = info(ws2)
  writeFileSync(join(userData, 'workspaces.json'), JSON.stringify({ workspaces: [w1, w2] }, null, 2), 'utf8')
  // browserEnabled:true = main 启动期对主窗口 appendSwitch(remote-debugging-port=CAR_CDP_PORT)——CDP 驱动缝
  writeFileSync(join(userData, 'browser-settings.json'), JSON.stringify({ browserEnabled: true }, null, 2), 'utf8')

  // 批 E 夹具：文件变更审查（S-diff）——写前备份件落在 userData/backups/<夹具目录>/<sid>/op-N/ 下
  // （宿主 file:diff 按备份根做词法校验后经 fs_read 管线读取）；工作区文件的当前盘面决定安全评估：
  //   T1 新建 docs/change.md（无写前备份 → 不可还原）· T2 覆盖 docs/change.md（盘面 == after → safe）+ 新建 docs/other.md（两张卡成组 → 组头「修改 2 个文件」）
  //   T3 删除 out/vanish.txt（盘面被外部重建 → unsafe）
  const shaOf = (s) => createHash('sha256').update(s, 'utf8').digest('hex')
  const diffSid = 'S-diff'
  const backupFile = (n, name, content) => {
    const p = join(userData, 'backups', 'e2e-ws', diffSid, `op-${n}`, name)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, content, 'utf8')
    return { path: p, bytes: Buffer.byteLength(content, 'utf8') }
  }
  const changeV1 = '# 变更走查\n\n第一行\n第二行\n第三行\n'
  const changeV2 = '# 变更走查\n\n第一行（已改）\n第二行\n第三行\n第四行（新增）\n'
  const changeBk = backupFile(2, 'change.md', changeV1)
  writeFileSync(join(ws, 'docs', 'change.md'), changeV2, 'utf8')
  writeFileSync(join(ws, 'docs', 'other.md'), '# 另一文件\n', 'utf8')
  const vanish = '请删掉我\n'
  const vanishBk = backupFile(3, 'vanish.txt', vanish)
  writeFileSync(join(ws, 'out', 'vanish.txt'), '外部进程重建的内容\n', 'utf8')
  const diffCalls = [
    [{ id: 'call_1_create', tool: 'fs_write', args: { path: 'docs/change.md', content: changeV1 }, result: { ok: true, path: 'docs/change.md', bytes: Buffer.byteLength(changeV1, 'utf8'), sha256: shaOf(changeV1) } }],
    [{ id: 'call_2_modify', tool: 'fs_write', args: { path: 'docs/change.md', content: changeV2 }, result: { ok: true, path: 'docs/change.md', bytes: Buffer.byteLength(changeV2, 'utf8'), sha256: shaOf(changeV2), backup: { path: changeBk.path, bytes: changeBk.bytes } } },
     { id: 'call_2_other', tool: 'fs_write', args: { path: 'docs/other.md', content: '# 另一文件\n' }, result: { ok: true, path: 'docs/other.md', bytes: Buffer.byteLength('# 另一文件\n', 'utf8'), sha256: shaOf('# 另一文件\n') } }],
    [{ id: 'call_3_delete', tool: 'fs_delete', args: { path: 'out/vanish.txt' }, result: { ok: true, path: 'out/vanish.txt', deletedSha256: shaOf(vanish), deletedBytes: Buffer.byteLength(vanish, 'utf8'), backup: { path: vanishBk.path, bytes: vanishBk.bytes } } }],
  ]

  const out = {
    ws,
    ws2,
    userData,
    wsId: w1.id,
    ws2Id: w2.id,
    main: buildChain(ws, 'S-main', '批C主会话', {
      turns: 30,
      tag: 'MAIN',
      userText: (t) => (t === 1 ? 'Q1：请读取 src/mod1.ts 并总结导出面与调用点（这条刻意写长，用来验问题地图摘要截断）' : `Q${t}：请读取 src/mod${t}.ts 并总结`),
      needleOldTurn: 2,
      groupTurns: [3, 25],
      thinkNeedleTurn: 26,
    }),
    other: buildChain(ws, 'S-other', '批C另一会话', {
      turns: 2,
      tag: 'OTHER',
      userText: (t) => `OTHER-Q${t}：另一会话的第 ${t} 问`,
    }),
    ws2main: buildChain(ws2, 'S-main', '第二工作区同sid', {
      turns: 2,
      tag: 'WS2',
      userText: (t) => `WS2-Q${t}：第二工作区同 sid 的第 ${t} 问`,
    }),
    // 哨兵会话：1 回合 3 张工具卡，逐卡带「授权决策 APPROVED（policy）」叙事行（分组触发 + 真 DOM 消毒 + 可见性哨兵用）
    sentinel: buildChain(ws, 'S-sentinel', '哨兵会话', {
      turns: 1,
      tag: 'SENTINEL',
      userText: (t) => `SENTINEL-Q${t}`,
      policyAuthz: true,
    }),
    // 布局哨兵会话：1 回合 todo_write（三态）+ bash/start→bash/exit（折叠头/展开明细/输入卡两行布局断言用）
    dock: buildChain(ws, 'S-dock', '布局走查会话', {
      turns: 1,
      tag: 'DOCK',
      userText: (t) => `DOCK-Q${t}：布局走查`,
      dock: true,
    }),
    // 会话产出会话：2 回合 fs_write（成功 4 个含草稿类路径 + 失败 1 + 写后删 1——产出区文件条 / 多块展示断言用）
    prod: buildChain(ws, 'S-prod', '产出走查会话', {
      turns: 2,
      tag: 'PROD',
      userText: (t) => `PROD-Q${t}：产出走查`,
      produced: true,
    }),
    // 批 D 夹具：子链（父 = S-main；索引标题由派生时写入）——父行「N 子链」入口 + 只读对话视图断言用
    child: buildChain(ws, 'S-child', '子 Agent · 批D子链', {
      turns: 1,
      tag: 'CHILD',
      userText: (t) => `CHILD-Q${t}：子链的首条消息`,
      parentSessionId: 'S-main',
    }),
    // 批 D 夹具：无索引标题会话——自动标题 = 首条 user 消息前 24 字（titleAuto）断言用
    auto: buildChain(ws, 'S-auto', '(不写索引)', {
      turns: 1,
      tag: 'AUTO',
      userText: (t) => `这是批D自动标题夹具的首条消息，长度明显超过二十四个字，用来验证截断与省略号`,
      noTitle: true,
    }),
    // 批 E 夹具：文件变更审查会话——新建 / 覆盖（safe）/ 删除（unsafe）三次成功变更（变更摘要行 · 工具卡入口 · diff 页签 · 还原断言用）
    diff: buildChain(ws, diffSid, '变更走查会话', {
      turns: 3,
      tag: 'DIFF',
      userText: (t) => `DIFF-Q${t}：变更走查`,
      diff: diffCalls,
    }),
  }
  return out
}

function posixBasename(p) {
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? p
}