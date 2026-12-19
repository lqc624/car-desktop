// CAR Desktop e2e · 本仓 Electron 启动器（Node 直接 spawn，不走 Git Bash）
// 相对旧 launch.sh 的修正：动态端口（不再固定 9342）· 只杀自己 spawn 的进程树（不再 taskkill /IM electron.exe）·
// 每次 run 独立 userData（冷启前清缓存锁）· 等 /json/list 出现 index.html 页目标。
import { spawn, spawnSync } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'

/** 取一个当前空闲的 loopback 端口（listen(0) 后立即释放） */
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

const CACHE_DIRS = ['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'DevToolsActivePort']
const OCCLUSION_FLAGS = [
  '--disable-features=CalculateNativeWinOcclusion',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
]

/** 只杀自己 spawn 的进程树（pid 级） */
function killTree(pid) {
  if (!pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ } }
  }
}

/**
 * 启动本仓 electron（dist-electron/main.cjs + dist/renderer）。
 * @param {{appDir:string, userDataDir:string, cdpPort:number, logPath:string}} opts
 */
export async function launchElectron({ appDir, userDataDir, cdpPort, logPath }) {
  mkdirSync(userDataDir, { recursive: true })
  for (const d of CACHE_DIRS) rmSync(join(userDataDir, d), { recursive: true, force: true })

  const exe = join(appDir, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron')
  if (!existsSync(exe)) throw new Error('找不到 electron 可执行文件: ' + exe)

  const log = createWriteStream(logPath, { flags: 'w' })
  const child = spawn(exe, ['.', ...OCCLUSION_FLAGS], {
    cwd: appDir,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'ELECTRON_RUN_AS_NODE')),
      // 隔离 userData（main.ts 验收缝）+ CDP 固定端口只绑本实例 + 假凭据（真 key 不进 e2e）
      CAR_USER_DATA_OVERRIDE: userDataDir,
      CAR_CDP_PORT: String(cdpPort),
      OPENAI_API_KEY: 'mock-key',
      ANTHROPIC_API_KEY: 'mock-key',
      CAR_ALLOW_ENV_CREDENTIALS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.stdout.pipe(log)
  child.stderr.pipe(log)
  let exited = false
  let exitInfo = null
  child.on('exit', (code, signal) => { exited = true; exitInfo = { code, signal } })

  // 等 /json/list 出现渲染页目标（上限 40s）
  const deadline = Date.now() + 40000
  let ready = false
  while (Date.now() < deadline) {
    if (exited) break
    try {
      const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()
      if (Array.isArray(list) && list.some((t) => t.type === 'page' && String(t.url).includes('index.html'))) { ready = true; break }
    } catch { /* 尚未监听 */ }
    await new Promise((r) => setTimeout(r, 300))
  }
  if (!ready) {
    killTree(child.pid)
    throw new Error(`CDP 端口 ${cdpPort} 未就绪（40s）。app.log 末尾：\n` + safeTail(logPath))
  }

  return {
    pid: child.pid,
    child,
    get exited() { return exited },
    get exitInfo() { return exitInfo },
    async stop() {
      if (!exited) {
        killTree(child.pid)
        await new Promise((r) => setTimeout(r, 800))
      }
      await new Promise((r) => { log.end(r); setTimeout(r, 300) })
    },
  }
}

function safeTail(path) {
  try {
    return readFileSync(path, 'utf8').slice(-1200)
  } catch { return '(unreadable)' }
}