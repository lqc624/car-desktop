/**
 * OR-A1 · 关窗保活设置持久化（清单 H10 = Q-OR-1 裁「立项最小」；《Orca多Agent开发环境借鉴与CAR立项方案》§4.1）
 *
 * 口径：
 *  - 存储 = `<userData>/keep-alive.json`（browser-settings.json 分置先例——独立设置事实）；
 *    原子写 tmp+rename；损坏回退出厂值并写回（不 fail-open）；
 *  - keepAliveEnabled 出厂 = false（**缺省关 = deny-by-default**：关闭态 window-all-closed 行为与现状逐字节一致
 *    〔app.quit〕、托盘不创建——空态零漂移）；开启 = 关全部窗不退出、托盘常驻、宿主继续跑长任务；
 *  - **后台回合完成通知不另开路径**：复用 DL 批 desktopNotify（缺省关，Run 收口推桌面通知）——保活只延长进程生命，
 *    不新增第二通知权威（Q-OR-1「系统通知缺省关」由既有 DL 开关承载）；
 *  - host-core（utilityProcess）与 main 共读本 store（零 electron 依赖模块，双进程同构——browserStore 同款）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export interface KeepAliveSettings {
  version: 1
  updatedAt: number
  /** 关窗保活开关——缺省关（Q-OR-1）；开启 = 关全部窗不退出 + 托盘常驻 + 显式退出走优雅收口 */
  keepAliveEnabled: boolean
}

export function factoryKeepAliveSettings(): KeepAliveSettings {
  return { version: 1, updatedAt: Date.now(), keepAliveEnabled: false }
}

export interface KeepAliveSettingsStore {
  get(): KeepAliveSettings
  set(patch: Partial<Pick<KeepAliveSettings, 'keepAliveEnabled'>>): KeepAliveSettings
}

export function createKeepAliveStore(userDataDir: string): KeepAliveSettingsStore {
  const file = path.join(userDataDir, 'keep-alive.json')
  let state = load()
  function load(): KeepAliveSettings {
    if (!existsSync(file)) return factoryKeepAliveSettings()
    try {
      return sanitize(JSON.parse(readFileSync(file, 'utf8')) as Partial<KeepAliveSettings>)
    } catch {
      const factory = factoryKeepAliveSettings()
      persist(factory)
      return factory
    }
  }
  function sanitize(raw: Partial<KeepAliveSettings>): KeepAliveSettings {
    return {
      version: 1,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
      keepAliveEnabled: raw.keepAliveEnabled === true,
    }
  }
  function persist(next: KeepAliveSettings): void {
    mkdirSync(userDataDir, { recursive: true })
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    renameSync(tmp, file)
  }
  return {
    get: () => state,
    set(patch) {
      state = sanitize({ ...state, ...patch, updatedAt: Date.now() })
      persist(state)
      return state
    },
  }
}
