import { useRef, type KeyboardEvent, type ReactNode } from 'react'
import { Link, matchPath, useLocation } from 'react-router-dom'
import {
  INDICATOR_INK_SWAP,
  INDICATOR_ITEM,
  SlidingIndicator,
} from '@/components/ui/SlidingIndicator'
import { cx, GLASS_BAR } from '@/components/ui/styles'

export interface PillTab {
  /** Where the tab goes. */
  to: string
  /** The tab's words; always shown, so the icon never stands alone. */
  label: string
  /** A glyph above or beside the words, decorative. */
  icon?: ReactNode
  /**
   * Whether `to` must match the whole path (`/` for Home) or also its
   * children (`/list` for `/list/watching`). `true` by default for `/`.
   */
  end?: boolean
  /** Overrides the path match: active when this returns true for the pathname. */
  isActive?: (pathname: string) => boolean
}

export interface PillTabBarProps {
  /** Names the navigation landmark — "Main". */
  label: string
  tabs: readonly PillTab[]
  /** Ask React Router for the route cross-fade (the shell passes it where it is supported). */
  viewTransition?: boolean
  /**
   * `fixed` (default): floats over the page above the home indicator, inset
   * from the screen's rounded corners. `static`: in the flow, for a caller
   * that positions it.
   */
  position?: 'fixed' | 'static'
  className?: string
}

function tabIsActive(tab: PillTab, pathname: string): boolean {
  if (tab.isActive !== undefined) return tab.isActive(pathname)
  const end = tab.end ?? tab.to === '/'
  return matchPath({ path: tab.to, end }, pathname) !== null
}

/**
 * The phone's floating pill tab bar (M22; mock `Phone.dc.html`): glass, round,
 * every tab an equal share of the width and at least 46px tall, the current
 * one under the light pill that slides between them (`SlidingIndicator`).
 *
 * Real links, `aria-current="page"` on the current one. One tab stop: the
 * arrow keys (Home, End) move focus along the bar; Enter follows the link, as
 * a link does — an arrow never navigates on its own.
 *
 * Safe-area aware: its bottom clears the home indicator and its sides clear
 * the screen's corners (`env(safe-area-inset-*)`); the page under it needs a
 * matching bottom padding, which is the shell's job.
 */
export function PillTabBar({
  label,
  tabs,
  viewTransition,
  position = 'fixed',
  className,
}: PillTabBarProps) {
  const { pathname } = useLocation()
  const bar = useRef<HTMLDivElement | null>(null)
  const activeIndex = tabs.findIndex((tab) => tabIsActive(tab, pathname))
  const focusIndex = activeIndex === -1 ? 0 : activeIndex

  const onKeyDown = (event: KeyboardEvent<HTMLAnchorElement>, index: number) => {
    let next: number | null = null
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = tabs.length - 1
    if (next === null) return
    event.preventDefault()
    bar.current?.querySelectorAll<HTMLAnchorElement>(`[${INDICATOR_ITEM}]`)[next]?.focus()
  }

  return (
    <nav
      aria-label={label}
      className={cx(
        position === 'fixed' &&
          'fixed right-[calc(env(safe-area-inset-right,0px)+16px)] bottom-[calc(env(safe-area-inset-bottom,0px)+14px)] left-[calc(env(safe-area-inset-left,0px)+16px)] z-40',
        className,
      )}
    >
      <div
        ref={bar}
        className={cx('group/tabs relative flex gap-1 rounded-full p-[5px]', GLASS_BAR)}
      >
        <SlidingIndicator container={bar} active={activeIndex} className="rounded-full bg-text" />
        {tabs.map((tab, index) => {
          const active = index === activeIndex
          return (
            <Link
              key={tab.to}
              to={tab.to}
              viewTransition={viewTransition}
              aria-current={active ? 'page' : undefined}
              tabIndex={index === focusIndex ? 0 : -1}
              data-indicator-item=""
              onKeyDown={(event) => {
                onKeyDown(event, index)
              }}
              className={cx(
                'relative flex min-h-[46px] min-w-0 flex-1 items-center justify-center gap-1.5 rounded-full px-2 text-[13px]',
                INDICATOR_INK_SWAP,
                active
                  ? 'bg-text font-semibold text-ground group-data-[indicator-measured]/tabs:bg-transparent'
                  : 'font-medium text-soft',
                'focus-visible:outline-2 focus-visible:-outline-offset-2',
                // Teal on the light pill is 1.5:1; the deep teal is 5.1:1 there.
                active ? 'focus-visible:outline-deep' : 'focus-visible:outline-accent',
              )}
            >
              {tab.icon === undefined ? null : (
                <span aria-hidden className="flex items-center">
                  {tab.icon}
                </span>
              )}
              <span className="truncate">{tab.label}</span>
            </Link>
          )
        })}
      </div>
    </nav>
  )
}
