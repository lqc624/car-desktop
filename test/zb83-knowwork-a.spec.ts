/**
 * KnowWork 批 A（zb83；清单 H2~H9 = Q-CW1~6 裁决；2027-01-02 用户令「开工」）
 *
 * 设计：《KnowWork工作台借鉴与CAR工作台设计-2026-12-29》§4 CW-1/CW-2 + §9.1 裁决回填。
 * 本 spec 覆盖批 A：CW-2 执行上下文条（零新 IPC、合并策略下拉）+ CW-1 工作区文件停靠页（3 新 IPC + 有限内容搜索 + file:reveal）。
 *
 * 红绿对拍：HEAD 上 workbench-context.ts / workspace-files 新函数 / WorkbenchContextBar / WorkspaceFilePanel 不存在 → 红。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  CONTEXT_BAR_EXPLAIN,
  countCommandRules,
  countFileRules,
  policyLabel,
  securityCountsText,
  summarizeWorkbenchSecurity,
} from '../src/shared/workbench-context.ts'
import {
  CONTENT_MAX_FILE_BYTES,
  FS_LIST_MAX_LIMIT,
  listDirLevel,
  searchWorkspaceContent,
  searchWorkspacePaths,
} from '../src/host-core/workspace-files.ts'
import { createHostService } from '../src/host-core/service.ts'
import { DOCK_FILES_ID, filesTab, normalizeDock } from '../src/renderer/right-dock.ts'
import { isDangerousPathShape } from '../src/shared/file-preview.ts'
import type { CommandSecurityState, FileSecurityState, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

const src = (p: string): string => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const tmp = (label: string): string => mkdtempSync(join(tmpdir(), `car-zb83-${label}-`))
function put(root: string, rel: string, content: string): void {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, content, 'utf8')
}

function fileState(rules: Array<[string, string, string]>): FileSecurityState {
  return {
    version: 1,
    updatedAt: 0,
    rules: rules.map(([read, write, del], i) => ({ id: 'f' + i, path: '/p' + i, read: read as 'allow', write: write as 'allow', delete: del as 'allow' })),
    networkRules: [],
  }
}
function cmdState(tiers: string[]): CommandSecurityState {
  return { version: 1, updatedAt: 0, rules: tiers.map((t, i) => ({ id: 'c' + i, pattern: 'x' + i, kind: 'prefix' as const, tier: t as 'allow' })) }
}

// ———————— CW-2 纯逻辑：安全计数 ————————

test('CW2-1 countFileRules：read/write/delete 三档逐档计数', () => {
  const s = fileState([['allow', 'ask', 'deny'], ['allow', 'allow', 'allow'], ['deny', 'ask', 'ask']])
  assert.deepEqual(countFileRules(s), { allow: 4, deny: 2, ask: 3 })
  assert.deepEqual(countFileRules(fileState([])), { allow: 0, deny: 0, ask: 0 })
})

test('CW2-2 countCommandRules：按 rule.tier 计数', () => {
  assert.deepEqual(countCommandRules(cmdState(['allow', 'allow', 'deny', 'ask'])), { allow: 2, deny: 1, ask: 1 })
  assert.deepEqual(countCommandRules(cmdState([])), { allow: 0, deny: 0, ask: 0 })
})

test('CW2-3 summarizeWorkbenchSecurity：两面均成功 available=true；任一 null = false（fail-visible，不显示 0）', () => {
  const f = fileState([['allow', 'allow', 'allow']])
  const c = cmdState(['deny'])
  const ok = summarizeWorkbenchSecurity(f, c)
  assert.equal(ok.available, true)
  assert.deepEqual(ok.file, { allow: 3, deny: 0, ask: 0 })
  assert.deepEqual(ok.command, { allow: 0, deny: 1, ask: 0 })
  assert.equal(summarizeWorkbenchSecurity(null, c).available, false)
  assert.equal(summarizeWorkbenchSecurity(f, null).available, false)
  assert.equal(summarizeWorkbenchSecurity(null, null).available, false)
})

test('CW2-4 securityCountsText / policyLabel / 固定解释文案', () => {
  const ok = summarizeWorkbenchSecurity(fileState([['allow', 'deny', 'ask']]), cmdState(['allow', 'deny']))
  assert.equal(securityCountsText(ok), '文件 1/1/1 · 命令 1/1/0')
  assert.equal(securityCountsText(summarizeWorkbenchSecurity(null, null)), '规则不可用')
  assert.equal(policyLabel('default'), '默认安全')
  assert.equal(policyLabel('session'), '会话内放行')
  assert.equal(policyLabel('readonly'), '只读模式')
  assert.match(CONTEXT_BAR_EXPLAIN, /工作区外读写一律硬拒/)
  assert.match(CONTEXT_BAR_EXPLAIN, /deny 规则先于档位生效/)
})

// ———————— CW-2 静态门 ————————

test('CW2-5 静态门·上下文条组件 + ChatHeader 第二行 + 合并移除工具栏策略下拉（/policy 与 .policy-menu 保留）', () => {
  const bar = src('src/renderer/WorkbenchContextBar.tsx')
  for (const tid of ['workbench-context-bar', 'wb-ws', 'wb-policy-btn', 'wb-policy-menu', 'wb-security', 'wb-model', 'wb-info', 'wb-open-security']) {
    assert.ok(bar.includes(`data-testid="${tid}"`), `上下文条 testid：${tid}`)
  }
  assert.match(bar, /className="ctx-pop policy-menu"/, '.policy-menu 类保留（/policy 命令与 e2e C5-2 选择器）')
  assert.match(bar, /onPolicyChange\(p\)/, '档位切换走注入回调（App switchPolicy → session:set-policy）')
  assert.match(bar, /securityCountsText\(security\)/)
  assert.match(bar, /CONTEXT_BAR_EXPLAIN/)
  const header = src('src/renderer/ChatHeader.tsx')
  assert.match(header, /<WorkbenchContextBar \{\.\.\.contextBar\} \/>/, 'ChatHeader 第二行渲染上下文条')
  assert.match(header, /contextBar: WorkbenchContextBarProps/)
  assert.doesNotMatch(header, /data-testid="chat-status-policy"/, '首行策略 chip 已移入上下文条（避免两处同语义）')
  assert.doesNotMatch(header, /data-testid="chat-status-model"/, '首行模型 chip 已移入上下文条')
  const app = src('src/renderer/App.tsx')
  assert.match(app, /contextBar=\{\{[\s\S]*?onPolicyChange: \(p\) => void switchPolicy\(p\)/)
  assert.match(app, /security: securitySummary/)
  assert.match(app, /onOpenSecurity: \(\) => setView\('security'\)/)
  assert.match(app, /summarizeWorkbenchSecurity\(fileSec, cmdSec\)/)
  assert.match(app, /fileSecurityGet\(\)/)
  assert.match(app, /commandSecurityGet\(\)/)
  assert.doesNotMatch(app, /🛡 \{policy === 'default'/, '工具栏策略下拉按钮已移除（合并进上下文条）')
  assert.match(app, /case 'policy':/, '/policy 命令保留')
  const pure = src('src/shared/workbench-context.ts')
  assert.doesNotMatch(pure, /from 'electron'/, '纯逻辑零 electron')
  assert.doesNotMatch(pure, /from 'react'/, '纯逻辑零渲染依赖')
})

// ———————— CW-1 宿主纯函数：单层列举 ————————

function fixture(): string {
  const root = tmp('ws')
  put(root, 'b.txt', 'B')
  put(root, 'a.txt', 'A')
  put(root, 'sub/c.txt', 'C')
  put(root, 'sub/d.txt', 'D')
  put(root, '.car/secret.jsonl', '{}')
  put(root, 'node_modules/x.js', 'x')
  return root
}

test('CW1-1 listDirLevel：目录在前名称序、只读元数据、.car/node_modules 跳过、链接不列', () => {
  const root = fixture()
  try { symlinkSync(join(root, 'a.txt'), join(root, 'link.txt')) } catch { /* win32 无符号链接特权 = 跳过该断言 */ }
  // junction（目录联接）win32 免特权可建——lstat.isSymbolicLink 视同链接，不列不跟进（KW07 可观测）
  try { symlinkSync(join(root, 'sub'), join(root, 'linkdir'), 'junction') } catch { /* 平台不支持 = 跳过 */ }
  const r = listDirLevel(root, '')
  const names = r.entries.map((e) => `${e.kind}:${e.name}`)
  assert.deepEqual(names, ['dir:sub', 'file:a.txt', 'file:b.txt'], '目录在前、名称序；.car/node_modules/链接/junction 不列')
  const a = r.entries.find((e) => e.name === 'a.txt')!
  assert.equal(a.size, 1)
  assert.equal(typeof a.mtimeMs, 'number')
  assert.equal(r.nextCursor, null)
  const sub = listDirLevel(root, 'sub')
  assert.deepEqual(sub.entries.map((e) => e.name), ['c.txt', 'd.txt'])
})

test('CW1-2 listDirLevel：入参守卫拒绝对路径 / .. / 盘符；越界拒；非目录拒', () => {
  const root = fixture()
  assert.throws(() => listDirLevel(root, '/etc'), /非法目录路径/)
  assert.throws(() => listDirLevel(root, '../outside'), /非法目录路径/)
  assert.throws(() => listDirLevel(root, 'C:/x'), /非法目录路径/)
  assert.throws(() => listDirLevel(root, 'a.txt'), /目标不是目录/)
  assert.throws(() => listDirLevel(root, 'nope'), /ENOENT/)
})

test('CW1-3 listDirLevel：cursor 分页 + limit 上限 200', () => {
  const root = tmp('page')
  for (let i = 0; i < 10; i++) put(root, `f${String(i).padStart(2, '0')}.txt`, 'x')
  const p1 = listDirLevel(root, '', { limit: 4 })
  assert.equal(p1.entries.length, 4)
  assert.equal(p1.truncated, true)
  assert.ok(p1.nextCursor)
  const p2 = listDirLevel(root, '', { limit: 4, cursor: p1.nextCursor! })
  assert.equal(p2.entries[0]!.name, 'f04.txt')
  const p3 = listDirLevel(root, '', { limit: 4, cursor: p2.nextCursor! })
  assert.equal(p3.entries.length, 2)
  assert.equal(p3.nextCursor, null)
  assert.equal(p3.truncated, false)
  assert.equal(listDirLevel(root, '', { limit: 9999 }).entries.length, 10, 'limit 封顶 200 内全列')
  assert.equal(FS_LIST_MAX_LIMIT, 200)
})

// ———————— CW-1 宿主纯函数：路径子串搜索 ————————

test('CW1-4 searchWorkspacePaths：大小写不敏感子串、目录与文件、不读内容、返回封顶', () => {
  const root = fixture()
  put(root, 'UPPER.txt', 'x')
  const r = searchWorkspacePaths(root, 'SUB')
  assert.deepEqual(r.entries.map((e) => e.path).sort(), ['sub', 'sub/c.txt', 'sub/d.txt'])
  assert.equal(searchWorkspacePaths(root, '.car').entries.length, 0, '.car 永不出现')
  const ci = searchWorkspacePaths(root, 'upper')
  assert.ok(ci.entries.some((e) => e.path === 'UPPER.txt'), '大小写不敏感：大写路径小写查询命中（KW09 可观测）')
  const many = tmp('many')
  for (let i = 0; i < 250; i++) put(many, `hit${i}.txt`, 'x')
  const capped = searchWorkspacePaths(many, 'hit', 200)
  assert.equal(capped.entries.length, 200)
  assert.equal(capped.truncated, true)
})

// ———————— CW-1 宿主纯函数：有限内容搜索（Q-CW3） ————————

test('CW1-5 searchWorkspaceContent：判定门拒的不读不报、只出路径+行号不出内容', () => {
  const root = tmp('content')
  put(root, 'ok.txt', 'line one\nNEEDLE here\nline three\nneedle again')
  put(root, 'denied.txt', 'NEEDLE secret')
  put(root, '.car/x.jsonl', 'NEEDLE')
  const r = searchWorkspaceContent(root, 'needle', {
    hardReject: (rel) => (rel === 'denied.txt' || rel.startsWith('.car') ? 'deny' : null),
    now: () => 0,
  })
  assert.deepEqual(r.entries.map((e) => e.path), ['ok.txt'], 'denied/.car 不读不报')
  assert.deepEqual(r.entries[0]!.lines, [2, 4], '命中行号 1 起')
  assert.equal('content' in r.entries[0]!, false, '不出内容')
})

test('CW1-6 searchWorkspaceContent：单文件 >64KB 跳过、NUL 二进制跳过、预算封顶 truncated', () => {
  const root = tmp('budget')
  put(root, 'big.txt', 'needle' + 'x'.repeat(CONTENT_MAX_FILE_BYTES))
  writeFileSync(join(root, 'bin.dat'), Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0x00, 0x01])) // needle + NUL
  put(root, 'small.txt', 'needle')
  const r = searchWorkspaceContent(root, 'needle', { hardReject: () => null, now: () => 0 })
  assert.deepEqual(r.entries.map((e) => e.path), ['small.txt'], 'big 超 64KB / bin 含 NUL 均跳过')
  // 时间预算：now 递增超 maxMs → truncated
  let clock = 0
  const r2 = searchWorkspaceContent(root, 'needle', { hardReject: () => null, now: () => (clock += 3000), maxMs: 2000 })
  assert.equal(r2.truncated, true)
})

// ———————— CW-1 宿主接线（createHostService dispatch） ————————

test('CW1-7 宿主接线：workspace:fs-list / search-files（路径与内容模式）经 dispatch 出正确面', async () => {
  const root = fixture()
  put(root, 'car.config.ts', "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'm' } }\n")
  put(root, 'note.txt', 'hello NEEDLE world')
  const svc = createHostService({ userDataDir: tmp('ud') })
  try {
    const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    const list = (await svc.dispatch('workspace:fs-list', { workspaceId: ws.id, dirPath: '' })) as { entries: Array<{ name: string; kind: string }> }
    assert.ok(list.entries.some((e) => e.name === 'sub' && e.kind === 'dir'))
    assert.equal(list.entries.some((e) => e.name === '.car'), false, '.car 不列')
    const path = (await svc.dispatch('workspace:search-files', { workspaceId: ws.id, query: 'note' })) as { entries: Array<{ path: string }> }
    assert.ok(path.entries.some((e) => e.path === 'note.txt'))
    const content = (await svc.dispatch('workspace:search-files', { workspaceId: ws.id, query: 'needle', contentSearch: true })) as { entries: Array<{ path: string; lines?: number[] }> }
    const hit = content.entries.find((e) => e.path === 'note.txt')
    assert.ok(hit, '内容搜索命中 note.txt')
    assert.deepEqual(hit!.lines, [1])
  } finally {
    svc.dispose()
  }
})

// ———————— CW-1 right-dock files kind + 零漂移 ————————

test('CW1-8 right-dock：files kind 往返持久；旧 dock 数据（无 files）normalize 逐字节等价', () => {
  const tab = filesTab()
  assert.equal(tab.id, DOCK_FILES_ID)
  assert.equal(tab.kind, 'files')
  const state = { tabs: [tab], activeId: DOCK_FILES_ID, fullscreen: false, collapsed: false }
  const round = normalizeDock(JSON.parse(JSON.stringify(state)))
  assert.deepEqual(round.tabs, [tab])
  assert.equal(round.activeId, DOCK_FILES_ID)
  // 旧数据（produced/changes/file）不含 files → normalize 不引入 files
  const old = { tabs: [{ id: 'produced', kind: 'produced' }, { id: 'file:/x', kind: 'file', path: '/x', source: 'produced' }], activeId: 'produced', fullscreen: false, collapsed: false }
  const norm = normalizeDock(old)
  assert.equal(norm.tabs.some((t) => t.kind === 'files'), false, '旧数据零漂移——不凭空引入 files')
  assert.equal(norm.tabs.length, 2)
})

// ———————— CW-1 静态门 ————————

test('CW1-9 静态门·IPC 全链 + file:reveal 危险形态闸 + 面板 testid + App 接线', () => {
  const contract = src('src/shared/ipc-contract.ts')
  assert.match(contract, /WorkspaceFsList: 'workspace:fs-list'/)
  assert.match(contract, /WorkspaceSearchFiles: 'workspace:search-files'/)
  assert.match(contract, /FileReveal: 'file:reveal'/)
  assert.match(contract, /export interface FsListResultDTO/)
  assert.match(contract, /export interface FileSearchResultDTO/)
  assert.match(contract, /workspaceFsList\(workspaceId: string, dirPath: string/)
  assert.match(contract, /workspaceSearchFiles\(workspaceId: string, query: string/)
  assert.match(contract, /fileReveal\(path: string\)/)
  const preload = src('src/main/preload.ts')
  assert.match(preload, /workspaceFsList: \(workspaceId, dirPath, cursor, limit\)/)
  assert.match(preload, /workspaceSearchFiles: \(workspaceId, query, opts\)/)
  assert.match(preload, /fileReveal: \(path\) => ipcRenderer\.invoke\(IpcChannel\.FileReveal, \{ path \}\)/)
  const main = src('src/main/main.ts')
  assert.match(main, /ipcMain\.handle\(IpcChannel\.WorkspaceFsList/)
  assert.match(main, /ipcMain\.handle\(IpcChannel\.WorkspaceSearchFiles/)
  assert.match(main, /ipcMain\.handle\(IpcChannel\.FileReveal/)
  assert.match(main, /if \(!path\.isAbsolute\(target\)\) return \{ ok: false, error: 'CAR-E-DESKTOP: file:reveal 仅绝对路径' \}/)
  assert.match(main, /if \(isDangerousPathShape\(target\)\)/)
  assert.match(main, /shell\.showItemInFolder\(target\)/)
  const service = src('src/host-core/service.ts')
  assert.match(service, /case IpcChannel\.WorkspaceFsList: \{[\s\S]*?listDirLevel\(/)
  assert.match(service, /case IpcChannel\.WorkspaceSearchFiles: \{[\s\S]*?searchWorkspaceContent\(root, query, \{[\s\S]*?hardReject: \(rel\) => fileSecurity\.hardReject\('read', rel, root\)/)
  const panel = src('src/renderer/WorkspaceFilePanel.tsx')
  for (const tid of ['workspace-file-panel', 'wf-search-input', 'wf-content-toggle', 'wf-refresh', 'wf-tree', 'wf-results', 'wf-menu', 'wf-act-preview', 'wf-act-reference', 'wf-act-system', 'wf-act-reveal', 'wf-act-copy']) {
    assert.ok(panel.includes(`data-testid="${tid}"`), `面板 testid：${tid}`)
  }
  assert.match(panel, /window\.car\.fileReveal\(absOf\(menu\.entry\.path\)\)/)
  assert.doesNotMatch(panel, /fs_write|fs_delete|capabilityWrite|fileRestore/, '面板无写动作 IPC（N-CW-3）')
  const app = src('src/renderer/App.tsx')
  assert.match(app, /data-testid="files-toggle"/)
  assert.match(app, /activeDockTab\?\.kind === 'files' && \(\s*<WorkspaceFilePanel/)
  assert.match(app, /onReference=\{referenceToComposer\}/)
  assert.match(app, /onPreview=\{openFilePreview\}/)
  const dock = src('src/renderer/right-dock.ts')
  assert.match(dock, /DOCK_FILES_ID = 'files'/)
  assert.match(dock, /case 'files':\s*return \{ id: DOCK_FILES_ID, kind: 'files' \}/)
  // 危险形态闸真值（file:reveal 复用）
  assert.equal(isDangerousPathShape('C:/ok/file.txt'), false)
  assert.equal(isDangerousPathShape('C:/bad/file.txt.'), true, '尾点')
  assert.equal(isDangerousPathShape('\\\\server\\share'), true, 'UNC')
  assert.equal(isDangerousPathShape('ms-settings:privacy'), true, '协议串')
})

test('CW1-10 零漂移守卫：旧 @ 候选 listWorkspaceEntries 与 120 条上限不动', () => {
  const wf = src('src/host-core/workspace-files.ts')
  assert.match(wf, /const MAX_ENTRIES = 120/, '@ 候选 120 条上限不动')
  assert.match(wf, /export function listWorkspaceEntries\(root: string, query = ''\)/, '旧函数字节保留')
  const contract = src('src/shared/ipc-contract.ts')
  assert.match(contract, /WorkspaceListFiles: 'workspace:list-files'/, '旧通道保留')
})
