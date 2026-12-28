/**
 * 0.38.0（清单 C 组 · Harness² H2-2）：harness 现态只读投影的桌面消费助手
 *
 * 内核侧 `dumpHarnessSurface`（governance/dump.ts，seam 出面）是单一权威——本助手只负责从会话句柄
 * 收集可得的面事实（工具面 / 续轮·压缩配置 / 记忆预算 / 子代理类型 / 授权能力 / 提示来源标签），
 * 交内核做规范化指纹 + redact + 只读投影。桌面不自实现指纹 / 哈希重算（禁私补内核）。
 *
 * 口径注记（最小消费面，如实）：装配拓扑（plugins/services/pending）的宿主 Context 尚未向 host-core
 * 暴露——本助手以空 Context 作装配基（harness 六组取自活句柄真实事实）；提示原文逐 turn 在 prepareTurn
 * 装配，此处只出来源标签（prompt 组指纹基于来源描述，原文指纹的宿主接线为后续）。两者均不 fabrication：
 * 缺省键缺席而非 null，空态零漂移由内核 dumpHarnessSurface 保证（s99）。
 */
import { Context, dumpHarnessSurface, type HarnessSurface } from '@lqc123qwe/car-runtime'

export interface HarnessHandleFacts {
  tools: ReadonlyArray<{ name: string; declaredSideEffect?: string; description?: string }>
  continuation?: unknown
  compaction?: unknown
  promptSource?: string
}
export interface HarnessMemoryFacts {
  entryCount: number
  budgetChars: number
  indexDrift?: number
}

/** 从活句柄事实收集 harness 面，交内核 dumpHarnessSurface 投影（只读、纯函数）。 */
export function harnessSurfaceOf(
  facts: HarnessHandleFacts,
  memory: HarnessMemoryFacts,
  subagentTypes: readonly string[],
  authzCapabilities: readonly string[],
): HarnessSurface {
  const ctx = new Context()
  return dumpHarnessSurface(ctx, {
    tools: facts.tools.map((t) => ({ name: t.name, sideEffect: t.declaredSideEffect, description: t.description })),
    policy: { continuation: facts.continuation, compaction: facts.compaction },
    memory: { budgetChars: memory.budgetChars, entryCount: memory.entryCount, indexDrift: memory.indexDrift ?? 0 },
    subagents: { types: [...subagentTypes] },
    authz: { capabilities: [...authzCapabilities] },
    ...(facts.promptSource ? { prompt: { source: facts.promptSource, text: facts.promptSource } } : {}),
  })
}