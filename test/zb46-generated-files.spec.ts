/**
 * zb46 · 会话产出区（2026-12-20 用户令「会话生成的文件要显示出来，并且能点击在右边显示多块区域展示，如 zcode 的」）
 *
 * 变更：
 *  - 会话生成文件 = 链上 fs_write 的成功结果（纯投影 generated-files.ts；之后被 fs_delete 成功删除的不列入）；
 *    失败 / 被拒 / 无对应调用的结果不算；同一文件的不同写法并成一条（覆写累计）。
 *  - 入口 = 顶栏「产出 N」（N > 0 才出现）→ 右侧产出区：文件条（正式产出在前、草稿在后）+ 多块展示
 *    （每个打开的文件一块，预览体复用文件查看器的 PreviewBody 与同一读取 / 打开管线）。
 *  - 消息里 fs_write 卡片的路径点开产出区的块（fs_read / 附件仍走查看器弹层）。
 *  - 草稿词法表迁到 shared/draft-path.ts（宿主进展判据与渲染层共用一份；渲染层 / shared 不得引宿主模块——带 node:fs）。
 *
 * 覆盖：
 *  - zb46-1 投影：成功 / 覆写合并 / 失败 / 被拒 / 孤儿结果 / 删除 / 只认 fs_write；路径归一键
 *  - zb46-2 草稿标注与展示序
 *  - zb46-3 草稿词法单一事实源（宿主导出的就是 shared 那个函数）
 *  - zb46-4 接线静态门：入口条件、产出区挂在会话列右侧、开块回调、卡片路径分流、读取 / 打开 / 上报管线、
 *            渲染层与 shared 不引宿主模块
 *  - zb46-5 样式静态门：会话列 + 右栏的行布局、右栏限宽、块区与预览体各自滚动
 * 屏上行为（点开 / 多块并存 / 活动块切换 / 关块 / 清空 / 收起 / 卡片入口）由 e2e produced-files PROD-1 ~ 7 在真窗口里验。
 */
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { generatedFilesOf, pathKey, sortForDisplay } from '../src/renderer/generated-files.ts'
import { isDraftPath } from '../src/shared/draft-path.ts'
import * as run from '../src/host-core/continuation-run.ts'
import type { SessionEventDTO } from '../src/shared/ipc-contract.ts'

const srcText = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const REPO = fileURLToPath(new URL('..', import.meta.url))

// ────────────── 合成链（事件形态 = 生产落链：toolCall {id, tool, args} / toolResult {id, result | error}） ──────────────

let seq = 0
const ev = (kind: 'toolCall' | 'toolResult', turnId: string, payload: unknown): SessionEventDTO =>
  ({ seq: ++seq, ts: 0, actor: kind === 'toolResult' ? 'plugin' : 'model', kind, turnId, payload }) as unknown as SessionEventDTO
const call = (id: string, tool: string, path: string, t = 'T1', extra: Record<string, unknown> = {}): SessionEventDTO =>
  ev('toolCall', t, { id, tool, args: { path, ...extra } })
const ok = (id: string, path: string, bytes = 10, t = 'T1'): SessionEventDTO => ev('toolResult', t, { id, result: { ok: true, path, bytes, sha256: 'ab12' } })

test('zb46-1 投影：fs_write 成功结果 = 生成事实；覆写合并；失败 / 被拒 / 孤儿结果不算；成功删除后不列入；只认 fs_write', () => {
  seq = 0
  assert.deepEqual(generatedFilesOf([]), [], '空链 = 无产出')
  const events: SessionEventDTO[] = [
    call('c1', 'fs_write', 'docs/a.md'),
    ok('c1', 'docs/a.md', 120),
    // 同一文件的另一种写法（反斜杠 + ./ 前缀）= 覆写同一条
    call('c2', 'fs_write', '.\\docs\\a.md', 'T2'),
    ok('c2', 'docs\\a.md', 200, 'T2'),
    // 失败 / 被拒：不算
    call('c3', 'fs_write', 'docs/fail.md'),
    ev('toolResult', 'T2', { id: 'c3', result: { ok: false, error: 'ENOSPC: no space left on device' } }),
    call('c4', 'fs_write', 'docs/denied.md'),
    ev('toolResult', 'T2', { id: 'c4', error: 'authorization-denied', granted: false, mode: 'default' }),
    // 孤儿结果（无对应调用）：不算
    ev('toolResult', 'T2', { id: 'ghost', result: { ok: true, path: 'ghost.md', bytes: 1 } }),
    // 非 fs_write 的结果带 path：不算
    call('c5', 'fs_read', 'src/mod.ts'),
    ev('toolResult', 'T2', { id: 'c5', result: { path: 'src/mod.ts', bytes: 1536, truncated: false, content: 'x' } }),
    call('c6', 'bash_run', 'x', 'T2', { command: 'echo hi > out.txt' }),
    ev('toolResult', 'T2', { id: 'c6', result: { ok: true, taskId: 'b1', state: 'running' } }),
    // 写后删：不列入；删除失败：保留
    call('c7', 'fs_write', 'out/gone.txt'),
    ok('c7', 'out/gone.txt', 5),
    call('c8', 'fs_write', 'out/keep.txt', 'T2'),
    ok('c8', 'out/keep.txt', 6, 'T2'),
    call('c9', 'fs_delete', 'out/gone.txt', 'T3'),
    ev('toolResult', 'T3', { id: 'c9', result: { ok: true, path: 'out/gone.txt', deletedSha256: 'zz', deletedBytes: 5 } }),
    call('c10', 'fs_delete', 'out/keep.txt', 'T3'),
    ev('toolResult', 'T3', { id: 'c10', result: { ok: false, error: 'EPERM' } }),
    // 删后再写：重新列入（新条目）
    call('c11', 'fs_write', 'out/gone.txt', 'T4'),
    ok('c11', 'out/gone.txt', 7, 'T4'),
  ]
  const files = generatedFilesOf(events)
  assert.deepEqual(files.map((f) => f.path), ['docs\\a.md', 'out/keep.txt', 'out/gone.txt'], '留下的是：覆写合并的一条 + 删除失败保留的 + 删后重写的（首次写出先后序）')
  const [a, keep, gone] = files as [typeof files[number], typeof files[number], typeof files[number]]
  assert.deepEqual([a.bytes, a.sha256, a.writes, a.turnId, a.firstSeq, a.lastSeq], [200, 'ab12', 2, 'T2', 2, 4], '覆写：大小 / 哈希 / 回合 / 最近 seq 取最新，首次 seq 不变，写出次数累计')
  assert.deepEqual([keep.writes, keep.turnId, keep.bytes], [1, 'T2', 6], '删除失败不影响条目')
  assert.deepEqual([gone.writes, gone.turnId, gone.firstSeq], [1, 'T4', 23], '删后重写 = 新条目（seq 取重写的成功结果事件）')
  assert.deepEqual([pathKey('.\\docs\\a.md'), pathKey('./docs/a.md'), pathKey('docs/a.md')], ['docs/a.md', 'docs/a.md', 'docs/a.md'], '路径归一键：分隔符与前缀写法并成一条')
})

test('zb46-2 草稿标注与展示序：正式产出在前、草稿在后（各自保持首次写出先后）', () => {
  seq = 0
  const events: SessionEventDTO[] = [
    call('d1', 'fs_write', '.tmp_scratch.py'),
    ok('d1', '.tmp_scratch.py'),
    call('d2', 'fs_write', 'docs/report.md'),
    ok('d2', 'docs/report.md'),
    call('d3', 'fs_write', 'tmp.out'),
    ok('d3', 'tmp.out'),
    call('d4', 'fs_write', 'out/notes.bak'),
    ok('d4', 'out/notes.bak'),
    call('d5', 'fs_write', 'tmp/report-final.md'),
    ok('d5', 'tmp/report-final.md'),
  ]
  const files = generatedFilesOf(events)
  assert.deepEqual(files.map((f) => [f.path, f.draft]), [
    ['.tmp_scratch.py', true],
    ['docs/report.md', false],
    ['tmp.out', true],
    ['out/notes.bak', true],
    ['tmp/report-final.md', false],
  ], '草稿词法：文件名 .tmp / tmp. 开头、.bak 结尾 = 草稿；tmp/ 目录下的正式文件不算')
  const shown = sortForDisplay(files)
  assert.deepEqual(shown.map((f) => f.path), ['docs/report.md', 'tmp/report-final.md', '.tmp_scratch.py', 'tmp.out', 'out/notes.bak'], '展示序：正式在前（先写先列）、草稿在后（先写先列）')
  assert.equal(files[0]?.path, '.tmp_scratch.py', '展示排序不改写投影本身的顺序')
})

test('zb46-3 草稿词法单一事实源：宿主 continuation-run 导出的 isDraftPath 就是 shared/draft-path 的那个函数', () => {
  assert.equal(run.isDraftPath, isDraftPath, '同一函数引用（两处各自实现 = 会漂移）')
  const hostRun = srcText('../src/host-core/continuation-run.ts')
  assert.match(hostRun, /import \{ isDraftPath, normalizePathLexical as normPath \} from '\.\.\/shared\/draft-path\.ts'\n\nexport \{ isDraftPath \}/, '宿主从 shared 引入并原样再导出')
  assert.equal(hostRun.includes('const normPath = (p: string): string =>'), false, '宿主里不再有自己的一份路径归一')
})

test('zb46-4 接线静态门：入口条件 / 产出区挂在会话列右侧 / 开块回调 / 卡片路径分流 / 读取-打开-上报管线 / 渲染层不引宿主模块', () => {
  const app = srcText('../src/renderer/App.tsx')
  assert.match(app, /const generatedFiles = useMemo\(\n    \(\) => sortForDisplay\(generatedFilesOf\(events\)\)\.map\(\(f\) => \(\{ \.\.\.f, abs: selected \? resolveViewerPath\(selected\.path, f\.path\) : f\.path \}\)\),\n    \[events, selected\],\n  \)/, '生成文件 = 链投影（按工作区根解析出绝对路径）')
  assert.match(app, /\{generatedFiles\.length > 0 && \(\n                <button\n                  className=\{`pill\$\{producedOpen \? ' on' : ''\}`\}\n                  data-testid="produced-toggle"/, '顶栏入口只在有生成文件时出现；开合产出区')
  assert.match(app, /\) : openId && selected \? \(\n          <div className="chat-row">\n          <section className=\{`chat\$\{sessionWindow\.view !== 'chat' \? ' alt-view' : ''\}`\}>/, '会话列外面套一行容器（0.33.0：section 带 View tab 的 alt-view 类）')
  assert.match(app, /\{activeDockTab\?\.kind === 'produced' && \(\n                <ProducedPane\n                  workspaceId=\{selected\.id\}\n                  sessionId=\{openId\}\n                  files=\{generatedFiles\}/, '产出区（右栏 dock 的 produced tab）随活动 tab 挂载')
  const chatAt = app.indexOf('<section className={`chat')
  const paneAt = app.indexOf('<ProducedPane')
  const rowCloseAt = app.indexOf('          </div>\n        ) : (\n          /* 0.33.0 会话窗口 P0-4')
  assert.ok(chatAt < paneAt && paneAt < rowCloseAt, '产出区在会话列之后、行容器闭合之前（同一行 → 右侧 dock）')
  assert.match(app, /const openProduced = \(rawPath: string\): void => \{\n    if \(!selected \|\| !openId\) return\n    const p = resolveViewerPath\(selected\.path, rawPath\)\n    setProducedBlocks\(\(prev\) => \(prev\.includes\(p\) \? prev : \[...prev, p\]\)\)\n    setProducedActive\(p\)\n    setProducedOpen\(true\)\n  \}/, '开块：路径按工作区根解析、已在则不重复、设为活动块、打开产出区')
  assert.match(app, /setProducedBlocks\(\[\]\)\n    setProducedActive\(null\)\n  \}, \[openId\]\)/, '切会话清空已打开的块')
  assert.match(app, /\{activeDockTab\?\.kind === 'file' && viewer && \(\n                <FileViewer target=\{viewer\} onClose=\{\(\) => setViewer\(null\)\} onRestored=\{onFileRestored\} embedded \/>/, '查看器嵌入右栏 dock 的文件 tab（fs_read 卡片 / 附件入口；0.30.0 批 E 多一个还原回执回调）')
  const stream = srcText('../src/renderer/ChatStream.tsx')
  assert.match(stream, /onClick=\{\(\) => \(card\.tool === 'fs_write' \? actions\.openProduced : actions\.openFileViewer\)\(card\.argsPath!\)\}/, '卡片路径分流：fs_write → 产出区块；其余 → 查看器')
  assert.match(stream, /openProduced: \(rawPath: string\) => void/, '聊天流动作面登记 openProduced')
  const pane = srcText('../src/renderer/ProducedPane.tsx')
  assert.match(pane, /import \{ PreviewBody \} from '\.\/FileViewer'/, '预览体复用文件查看器的 PreviewBody')
  assert.match(pane, /\.filePreview\(workspaceId, sessionId, path\)/, '读取 = file:preview（fs_read 同管线）')
  assert.match(pane, /const r = await window\.car\.fileShellOpen\(path, 'system'\)\n    if \(!r\.ok\) \{\n      setActionError\(r\.error \?\? '系统打开失败'\)\n      return\n    \}\n    try \{\n      await window\.car\.fileOpen\(workspaceId, sessionId, path, 'system'\)/, '打开 = 系统程序 + file/open 落链（shell 失败不落链）')
  assert.match(pane, /if \(!active\) return\n    reportNow\(true\)/, 'Z-7：只有活动块上报视图')
  assert.match(pane, /reportNow\(false\)\n    \}\n  \}, \[active, reportNow\]\)/, '切走 / 关块 / 关产出区 = 清态')
  assert.match(srcText('../src/renderer/FileViewer.tsx'), /export function PreviewBody\(/, 'PreviewBody 对外')
  // 渲染层与 shared 不得引宿主模块（宿主模块带 node:fs / node:path——进了渲染包会炸）
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const p = join(dir, name)
      return statSync(p).isDirectory() ? [] : [p]
    })
  const offenders = [...walk(join(REPO, 'src', 'renderer')), ...walk(join(REPO, 'src', 'shared'))]
    .filter((p) => /\.(ts|tsx)$/.test(p))
    .filter((p) => /from '\.\.?(\/\.\.)*\/host-core\//.test(readFileSync(p, 'utf8')))
    .map((p) => p.slice(REPO.length + 1))
  assert.deepEqual(offenders, [], '渲染层 / shared 里没有引宿主模块的文件')
})

test('zb46-5 样式静态门：会话列 + 右栏行布局（会话列可缩不溢出）；右栏限宽；块区与预览体各自滚动', () => {
  const css = srcText('../src/renderer/styles.css')
  assert.match(css, /\.chat-row \{ display: flex; flex: 1; min-height: 0; gap: 12px; \}/, '行容器：占满主区高度')
  assert.match(css, /\.chat-row > \.chat \{ flex: 1 1 0; min-width: 0; \}/, '会话列可收缩、不溢出')
  assert.match(css, /\.produced-pane \{ flex: 0 0 42%; min-width: 320px; max-width: 680px; min-height: 0; display: flex; flex-direction: column; overflow: hidden; /, '右栏：占行宽 42%、限宽、内部裁剪')
  assert.match(css, /\.pp-files \{ display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var\(--border\); flex-shrink: 0; max-height: 104px; overflow-y: auto; \}/, '文件条：可换行、限高滚动、不被压')
  assert.match(css, /\.pp-blocks \{ flex: 1; min-height: 0; overflow-y: auto; padding: 10px 12px; display: flex; flex-direction: column; gap: 10px; \}/, '块区：占余下高度、纵向滚动')
  assert.match(css, /\.pp-bbody \{ padding: 10px 12px; max-height: 46vh; overflow: auto; /, '预览体：单块限高、各自滚动（多块并存时不被一块占满）')
})
