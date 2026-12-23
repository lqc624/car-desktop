/**
 * 0.33.0 会话窗口 P0-3：右栏统一停靠面容器——多 tab（≥2 才出 tab 条，单 tab 时内容自带头部以满足既有产出区几何断言）+
 * 全屏切换 + 收起由 App 控制（tabs 为空或 collapsed 时不渲染）。
 *
 * 纯容器：不感知 tab 内容；子内容由 App 按活动 tab 渲染（ProducedPane / SessionChangesModal embedded /
 * FileViewer embedded / LineagePanel / ChainView embedded）。
 */
import type { MouseEvent as ReactMouseEvent, ReactElement, ReactNode } from 'react'
import { activeDockTabOf, dockTabTitle, type DockState, type DockTab } from './right-dock.ts'
import { dockKindIcon } from './ui-registry.ts'

export interface RightDockProps {
  state: DockState
  onActivate: (id: string) => void
  onCloseTab: (id: string) => void
  onToggleFullscreen: () => void
  /** 0.34.0 P2-10：push 模式像素宽度（widthPx 由 shell-layout 计算；full 态忽略） */
  widthPx?: number
  /** <768 窄屏自动全屏（不写回会话 dock 偏好） */
  forceFullscreen?: boolean
  spaceShort?: boolean
  onResizeStart?: (e: ReactMouseEvent<HTMLDivElement>) => void
  children: ReactNode
}

export function RightDock(props: RightDockProps): ReactElement | null {
  const { state, onActivate, onCloseTab, onToggleFullscreen, widthPx, forceFullscreen, spaceShort, onResizeStart, children } = props
  const tabs: DockTab[] = state.tabs
  const active = activeDockTabOf(state)
  if (tabs.length === 0 || !active) return null
  const full = state.fullscreen || forceFullscreen === true
  const multi = tabs.length > 1
  const style = !full && widthPx && widthPx > 0 ? { width: widthPx, flex: `0 0 ${widthPx}px` } : undefined
  return (
    <aside
      className={`right-dock${full ? ' full' : ''}${multi ? ' multi' : ' single'}`}
      data-testid="right-dock"
      data-kind={active.kind}
      data-active-id={active.id}
      data-space-short={spaceShort === true ? 'true' : 'false'}
      style={style}
    >
      {!full && onResizeStart && (
        <div className="rd-resizer" data-testid="right-dock-resizer" title="拖拽调整右栏宽度（300px ~ 视口 70%，中栏保底 400px）" onMouseDown={onResizeStart} />
      )}
      {!full && spaceShort === true && (
        <span className="rd-space-short" data-testid="dock-space-short" title="窗口较窄：中栏已保底 400px、右栏下限 300px——建议切换全屏右栏">
          空间不足
        </span>
      )}
      {multi ? (
        <div className="rd-tabs" data-testid="right-dock-tabs" role="tablist">
          {tabs.map((t) => {
            const on = t.id === active.id
            const title = dockTabTitle(t)
            return (
              <span key={t.id} className={`rd-tab${on ? ' on' : ''}`} data-dock-tab-id={t.id}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={on}
                  className="rd-tab-name"
                  data-testid={`right-dock-tab-${t.kind}`}
                  data-dock-tab-id={t.id}
                  title={title}
                  onClick={() => onActivate(t.id)}
                >
                  {dockKindIcon(t.kind)} {title}
                </button>
                <button
                  type="button"
                  className="rd-tab-close"
                  data-testid="right-dock-tab-close"
                  data-dock-tab-id={t.id}
                  title={`关闭 ${title}`}
                  onClick={() => onCloseTab(t.id)}
                >
                  ✕
                </button>
              </span>
            )
          })}
          <span className="rd-flex" />
          <button
            type="button"
            className="rd-full"
            data-testid="right-dock-fullscreen"
            title={full ? '还原右栏（退出全屏）' : '全屏右栏'}
            onClick={onToggleFullscreen}
          >
            {full ? '⤡' : '⤢'}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="rd-full rd-full-float"
          data-testid="right-dock-fullscreen"
          title={full ? '还原右栏（退出全屏）' : '全屏右栏'}
          onClick={onToggleFullscreen}
        >
          {full ? '⤡' : '⤢'}
        </button>
      )}
      <div className="rd-body" data-testid="right-dock-body">
        {children}
      </div>
    </aside>
  )
}