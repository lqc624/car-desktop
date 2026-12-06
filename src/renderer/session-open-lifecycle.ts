/**
 * 会话打开生命周期（批 D · S-07）：打开代次 + 删除墓碑。
 *
 * 纯状态模块，零 React / Electron 依赖。打开票据在调用入口同步取得，任何后续 await 都不能
 * 重新分配它；因此工作区数据加载完成的先后不会重排用户的打开意图。删除只给目标 key 立墓碑，
 * 不递增全局代次，故不会误伤另一条会话的在途打开。
 */
export interface OpenTicket {
  readonly key: string
  readonly generation: number
  /** 代次被更新打开取代，或目标 key 已删除 */
  isStale(): boolean
}

export interface OpenLifecycle {
  /** 开始一次打开：清除该 key 的旧墓碑并分配新代次（同步、不可延后） */
  begin(key: string): OpenTicket
  /** 外部工作区切换等全局失效：使所有既有票据失效 */
  invalidate(): number
  /** 删除成功：只使目标 key 的票据失效，不影响其它 key */
  remove(key: string): void
  isDeleted(key: string): boolean
}

export function createOpenLifecycle(): OpenLifecycle {
  let generation = 0
  const deleted = new Set<string>()
  return {
    begin(key) {
      deleted.delete(key)
      const ticketGeneration = ++generation
      return {
        key,
        generation: ticketGeneration,
        isStale: () => generation !== ticketGeneration || deleted.has(key),
      }
    },
    invalidate() {
      return ++generation
    },
    remove(key) {
      deleted.add(key)
    },
    isDeleted(key) {
      return deleted.has(key)
    },
  }
}
