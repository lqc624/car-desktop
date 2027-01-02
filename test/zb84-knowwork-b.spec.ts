/**
 * KnowWork 批 B（zb84；清单 H6/H8 = Q-CW2/CW6 批 B；2027-01-02 用户令「开工」）
 *
 * 设计：《KnowWork工作台借鉴与CAR工作台设计-2026-12-29》§4 CW-3/CW-4/CW-5 + §9.1 裁决。
 * CW-3 工作台首页（EmptySessionHero 原位升级三卡）/ CW-4 停靠面联动（产出/变更行定位 + 面板展开闪烁）/ CW-5 左栏两区（工作台/管理台可折叠）。
 *
 * 红绿对拍：HEAD 上 workbench-nav.ts / EmptySessionHero 三卡 / 定位接线不存在 → 红。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  NAV_GROUP_COLLAPSED_KEY,
  NAV_GROUP_DEFAULT,
  NAV_GROUP_LABEL,
  readNavGroupCollapsed,
  toggleNavGroup,
  writeNavGroupCollapsed,
} from '../src/renderer/workbench-nav.ts'
import type { KV } from '../src/renderer/kv.ts'

const src = (p: string): string => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

function memKV(): KV & { dump: Map<string, string> } {
  const m = new Map<string, string>()
  return {
    dump: m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => { m.set(k, v) },
    removeItem: (k: string) => { m.delete(k) },
  } as KV & { dump: Map<string, string> }
}

// ———————— CW-5 纯逻辑：折叠态读写 ————————

test('CW5-1 readNavGroupCollapsed：缺省展开；坏 JSON / 缺字段 / 非布尔回退展开（不 fail-open 成收起）', () => {
  assert.deepEqual(readNavGroupCollapsed(null), NAV_GROUP_DEFAULT)
  const kv = memKV()
  assert.deepEqual(readNavGroupCollapsed(kv), { workbench: false, manage: false })
  kv.setItem(NAV_GROUP_COLLAPSED_KEY, '{broken')
  assert.deepEqual(readNavGroupCollapsed(kv), { workbench: false, manage: false }, '坏 JSON 回退展开')
  kv.setItem(NAV_GROUP_COLLAPSED_KEY, JSON.stringify({ workbench: 'yes', manage: true }))
  assert.deepEqual(readNavGroupCollapsed(kv), { workbench: false, manage: true }, '非布尔回退 false')
  kv.setItem(NAV_GROUP_COLLAPSED_KEY, JSON.stringify({ workbench: true, manage: true }))
  assert.deepEqual(readNavGroupCollapsed(kv), { workbench: true, manage: true })
})

test('CW5-2 writeNavGroupCollapsed / toggleNavGroup：往返持久 + 切换单组', () => {
  const kv = memKV()
  assert.equal(writeNavGroupCollapsed(kv, { workbench: true, manage: false }), true)
  assert.deepEqual(readNavGroupCollapsed(kv), { workbench: true, manage: false })
  assert.equal(writeNavGroupCollapsed(kv, { workbench: false, manage: true }), true)
  assert.deepEqual(readNavGroupCollapsed(kv), { workbench: false, manage: true }, 'workbench:false 须如实持久（KB04 恒 true 可观测）')
  const next = toggleNavGroup({ workbench: true, manage: false }, 'manage')
  assert.deepEqual(next, { workbench: true, manage: true })
  assert.deepEqual(toggleNavGroup(next, 'workbench'), { workbench: false, manage: true })
  assert.equal(writeNavGroupCollapsed(null, NAV_GROUP_DEFAULT), false)
  assert.equal(NAV_GROUP_LABEL.workbench, '工作台')
  assert.equal(NAV_GROUP_LABEL.manage, '管理台')
})

// ———————— CW-5 静态门：左栏两区重组（视图/testid/深链不改，side-nav 两块保留） ————————

test('CW5-3 静态门·工作台/管理台组头 + 工作区块在管理台之前 + 两 side-nav 块保留（e2e navCount=2/itemCount=11）', () => {
  const app = src('src/renderer/App.tsx')
  assert.match(app, /data-testid="nav-group-workbench"/)
  assert.match(app, /data-testid="nav-group-manage"/)
  assert.match(app, /toggleNavGroupCollapsed\('workbench'\)/)
  assert.match(app, /toggleNavGroupCollapsed\('manage'\)/)
  assert.match(app, /\{!navGroupCollapsed\.workbench && \(<>/)
  assert.match(app, /\{!navGroupCollapsed\.manage && \(<>/)
  const wbIdx = app.indexOf('data-testid="nav-group-workbench"')
  const mgIdx = app.indexOf('data-testid="nav-group-manage"')
  assert.ok(wbIdx >= 0 && mgIdx >= 0 && wbIdx < mgIdx, '工作台组在管理台组之前（工作区/会话默认在顶部）')
  const sideNavCount = (app.match(/data-testid="side-nav"/g) ?? []).length
  assert.equal(sideNavCount, 2, '两个 side-nav 块保留（e2e dock-layout navCount=2）')
  // 视图一个不删（11 项管理视图 setView 仍在）
  for (const v of ['plugins', 'mcp', 'audit', 'dash', 'security', 'memory', 'caps', 'settings', 'persona', 'repowiki', 'deploy']) {
    assert.ok(app.includes(`setView('${v}')`), `管理视图保留：${v}`)
  }
  const nav = src('src/renderer/workbench-nav.ts')
  assert.doesNotMatch(nav, /from 'react'/, '纯逻辑零渲染依赖')
})

// ———————— CW-4 静态门：停靠面联动 ————————

test('CW4-1 静态门·产出/变更行定位 + 面板 locate 展开闪烁 + App locateInFilePanel', () => {
  const produced = src('src/renderer/ProducedPane.tsx')
  assert.match(produced, /onLocate\?: \(absPath: string\) => void/)
  assert.match(produced, /data-testid="produced-locate"/)
  assert.match(produced, /onClick=\{\(\) => onLocate\(f\.abs\)\}/)
  const changes = src('src/renderer/ChangesList.tsx')
  assert.match(changes, /onLocate\?: \(path: string\) => void/)
  assert.match(changes, /data-testid="change-locate"/)
  assert.match(changes, /onClick=\{\(\) => onLocate\(c\.path\)\}/)
  const panel = src('src/renderer/WorkspaceFilePanel.tsx')
  assert.match(panel, /locatePath\?: string \| null/)
  assert.match(panel, /locateSignal\?: number/)
  assert.match(panel, /setFlashPath\(locatePath\)/)
  assert.match(panel, /flashPath === entry\.path \? ' flash' : ''/)
  const app = src('src/renderer/App.tsx')
  assert.match(app, /const locateInFilePanel = \(rawPath: string\): void =>/)
  assert.match(app, /onLocate=\{locateInFilePanel\}/)
  assert.match(app, /locatePath=\{fileLocate\?\.path \?\? null\}/)
  assert.match(app, /locateSignal=\{fileLocate\?\.signal \?\? 0\}/)
})

// ———————— CW-3 静态门：工作台首页三卡 ————————

test('CW3-1 静态门·EmptySessionHero 三卡 + 显式「用此文件开始」+ 零新 IPC（复用 fs-list）+ 上半保留', () => {
  const hero = src('src/renderer/EmptySessionHero.tsx')
  for (const tid of ['empty-session-hero', 'hero-ws-select', 'hero-input', 'hero-send', 'workbench-home', 'home-continue', 'home-workspace', 'home-knowledge', 'home-session', 'home-file', 'home-pending', 'home-knowledge-btn', 'home-memory-btn', 'home-caps-btn']) {
    assert.ok(hero.includes(`data-testid="${tid}"`), `首页 testid：${tid}`)
  }
  assert.match(hero, /onStartWithFile\?: \(ws: WorkspaceInfo, relPath: string\) => void/)
  assert.match(hero, /onClick=\{\(\) => onStartWithFile\?\.\(ws, f\.path\)\}/)
  assert.match(hero, /disabled=\{f\.kind === 'dir'\}/, '目录不可「用此文件开始」')
  assert.match(hero, /workspaceFsList\(wsId, ''\)/, '复用既有 fs-list（零新 IPC）')
  assert.match(hero, /repoWikiGet\(wsId\)/)
  assert.match(hero, /memoryList\(wsId\)/)
  assert.match(hero, /capabilityList\(wsId\)/)
  assert.match(hero, /读取失败/, '读取失败显式 fail-visible')
  assert.doesNotMatch(hero, /window\.car\.(sendTurn|createSession)/, '首页自身零 LLM / 零建会话（建会话由 App onStartWithFile 显式承担）')
  const app = src('src/renderer/App.tsx')
  assert.match(app, /const startWithFile = async \(ws: WorkspaceInfo, relPath: string\): Promise<void> =>/)
  assert.match(app, /const info = await window\.car\.createSession\(ws\.id\)[\s\S]*?setViewer\(\{ workspaceId: ws\.id, sessionId: info\.sessionId/)
  assert.match(app, /const pendingCountOf = \(wsId: string\): number =>/)
  assert.match(app, /onStartWithFile=\{\(ws, rel\) => void startWithFile\(ws, rel\)\}/)
  assert.match(app, /sessionsByWs=\{sessionsByWs\}/)
})
