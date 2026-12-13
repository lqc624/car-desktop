import type { MouseEvent, ReactElement } from 'react'
import { mdLinkAction } from './chat-markdown'

/**
 * H-1（安全复核 2026-11-29 P0）：markdown 正文渲染体——链接门。
 *
 * 背景：DOMPurify 默认配置保留 `<a href>` 且可点——主窗口导航会把 window.car 桥整面移交
 * 远端页面（main 侧 will-navigate/setWindowOpenHandler 全拦后，此处是唯一泄压阀）：
 *  - http/https 链接 → window.car.openExternalUrl（main 侧 shell.openExternal，系统浏览器）；
 *  - 其余形态（相对路径/file:/javascript:/mailto: 等）→ preventDefault 吞掉（main 侧导航
 *    守卫是最终兜底，本门让用户点击有「无反应」的可见语义而非赌守卫）。
 * FileViewer.md 与 RepoWikiView 正文共用（两处 marked+DOMPurify 渲染点全量换装——H-1 复核清单）。
 * 0.25.0（ZS-4）：assistant 气泡正文亦经此落 DOM；协议判定改走 mdLinkAction（单一事实源——与气泡
 * 消毒策略表同向）。渲染层 `dangerouslySetInnerHTML` 仅此一处（zb29 静态门）。
 */
export function MdBody({ html, className }: { html: string; className?: string }): ReactElement {
  const guard = (e: MouseEvent<HTMLDivElement>): void => {
    const anchor = (e.target as HTMLElement | null)?.closest?.('a')
    if (!anchor) return
    e.preventDefault()
    e.stopPropagation()
    const action = mdLinkAction(anchor.getAttribute('href') ?? '')
    if (action.kind === 'external') void window.car.openExternalUrl(action.href)
  }
  return <div className={className} onClickCapture={guard} dangerouslySetInnerHTML={{ __html: html }} />
}
