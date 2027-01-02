/**
 * DL 批 · 交付层设置持久化（《桌面端交付层与超时结果补发-详细设计-2026-12-28》DL-1 / DL-5）
 *
 * 口径：
 *  - **缺省关**（deny-by-default）：desktopNotify = 「Run 结束后把终态文字推到桌面通知」——开启后宿主在每次
 *    回合提交时为该 Run 显式登记一条 desktop-notify 交付（登记入口仍是显式的：没有这个开关就没有任何登记，
 *    现状行为逐字节不变）；
 *  - 存储 = `<userData>/delivery-settings.json`；原子写 tmp+rename；损坏回退出厂值并写回（不 fail-open）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export interface DeliverySettings {
  version: 1
  updatedAt: number
  desktopNotify: boolean
}

export function factoryDeliverySettings(): DeliverySettings {
  return { version: 1, updatedAt: Date.now(), desktopNotify: false }
}

export interface DeliverySettingsStore {
  get(): DeliverySettings
  set(patch: Partial<Pick<DeliverySettings, 'desktopNotify'>>): DeliverySettings
}

export function createDeliverySettingsStore(userDataDir: string): DeliverySettingsStore {
  const file = path.join(userDataDir, 'delivery-settings.json')
  let state = load()
  function sanitize(v: Partial<DeliverySettings>): DeliverySettings {
    const f = factoryDeliverySettings()
    return { version: 1, updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : f.updatedAt, desktopNotify: v.desktopNotify === true }
  }
  function persist(s: DeliverySettings): void {
    mkdirSync(userDataDir, { recursive: true })
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify(s, null, 2), 'utf8')
    renameSync(tmp, file)
  }
  function load(): DeliverySettings {
    if (!existsSync(file)) return factoryDeliverySettings()
    try {
      return sanitize(JSON.parse(readFileSync(file, 'utf8')) as Partial<DeliverySettings>)
    } catch {
      const factory = factoryDeliverySettings()
      persist(factory)
      return factory
    }
  }
  return {
    get: () => ({ ...state }),
    set: (patch) => {
      state = sanitize({ ...state, ...patch, updatedAt: Date.now() })
      persist(state)
      return { ...state }
    },
  }
}
