/**
 * 草稿类路径词法（纯函数；宿主进展判据与渲染层产出列表共用——单一事实源，放 shared 两端都可引用）。
 */

/** 路径归一（纯词法）：去首尾引号 / 反引号、反斜杠 → 正斜杠、去 ./ 前缀与尾斜杠、不分大小写 */
export const normalizePathLexical = (p: string): string =>
  p
    .trim()
    .replace(/^[`"'“”‘’]+|[`"'“”‘’]+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
    .toLowerCase()

/**
 * 草稿类路径（2026-12-20 长任务实战缺口四；纯词法，保守）：文件名以 .tmp / tmp. / tmp_ / tmp- / ~ 开头，
 * 或以 .tmp / .temp / .bak / .swp / .swo / .orig / .rej / ~ 结尾——临时脚本、临时输出、编辑器备份这类过程文件。
 * 只用于进展判据与产出列表的排序标注（草稿类的写入与首见不计探索证据；写入计数与交付物判定不受影响）。
 * **不按目录名判**（tmp/ temp/ 下可能是正式产出），**不认 draft / 草稿 字样**（交付物的初稿就是正式推进）。
 */
export const isDraftPath = (p: string): boolean => {
  const n = normalizePathLexical(p)
  const base = n.slice(n.lastIndexOf('/') + 1)
  return /^(\.tmp|tmp[._-]|~)/.test(base) || /\.(tmp|temp|bak|swp|swo|orig|rej)$/.test(base) || /~$/.test(base)
}
