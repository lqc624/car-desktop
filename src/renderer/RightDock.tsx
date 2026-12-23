/**
 * 0.33.0 会话窗口 P0-3：右栏统一停靠面容器——多 tab（≥2 才出 tab 条，单 tab 时内容自带头部以满足既有产出区几何断言）+
 * 全屏切换 + 收起由 App 控制（tabs 为空或 collapsed 时不渲染）。
 *
 * 纯容器：不感知 tab 内容；子内容由 App 按活动 tab 渲染（ProducedPane / SessionChangesModal embedded /
 * FileViewer embedded / LineagePanel / ChainView embedded）。
 */
import type { ReactElement, ReactNode } from 'react'
import { activeDockTabOf, dockTabTitle, type DockState, type DockTab } from './right-dock.ts'

export interface RightDockProps {
  state: DockState
  onActivate: (id: string) => void
  onCloseTab: (id: string) => void
  onToggleFullscreen: () => void
  children: ReactNode
}

export function RightDock({ state, onActivate, onCloseTab, onToggleFullscreen, children }: RightDockProps): ReactElement | null {
  const tabs: DockTab[] = state.tabs
  const active = activeDockTabOf(state)
  if (tabs.length === 0 || !active) return null
  const multi = tabs.length > 1
  return (
    <aside
      className={`right-dock${state.fullscreen ? ' full' : ''}${multi ? ' multi' : ' single'}`}
      data-testid="right-dock"
      data-kind={active.kind}
      data-active-id={active.id}
    >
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
                  {t.kind === 'produced' ? '📄 ' : t.kind === 'changes' ? '✎ ' : t.kind === 'lineage' ? '⎇ ' : t.kind === 'subchain' ? '⑂ ' : '📎 '}
                  {title}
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
            title={state.fullscreen ? '还原右栏（退出全屏）' : '全屏右栏'}
            onClick={onToggleFullscreen}
          >
            {state.fullscreen ? '⤡' : '⤢'}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="rd-full rd-full-float"
          data-testid="right-dock-fullscreen"
          title={state.fullscreen ? '还原右栏（退出全屏）' : '全屏右栏'}
          onClick={onToggleFullscreen}
        >
          {state.fullscreen ? '⤡' : '⤢'}
        </button>
      )}
      <div className="rd-body" data-testid="right-dock-body">
        {children}
      </div>
    </aside>
  )
}