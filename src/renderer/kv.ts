/**
 * 0.26.0 批 C：端侧偏好存储形状（localStorage 的最小子集）。
 *
 * 草稿与快捷键重绑都是**端侧元数据**（Q-ZS4 裁决：一律 userData / localStorage，不落链）。纯函数面按
 * 存储注入——node 下无 localStorage，测试传替身；存储不可用（隐私模式 / 配额满）= 偏好降级，不阻塞。
 */
export interface KV {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}
