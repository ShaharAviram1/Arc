import { useEffect, useState, type RefObject } from 'react'
import { m } from 'motion/react'
import { indicatorTransition, useReducedMotion } from '@/lib/motion'
import { cx } from '@/components/ui/styles'

/** Where the active item sits inside its container, from `offset*`. */
interface Box {
  left: number
  top: number
  width: number
  height: number
}

interface Placement {
  /** Where the pill was drawn before the active item last changed. */
  from: Box | null
  /** Where it is going. */
  to: Box | null
  /** The active index the placement belongs to; a change remounts the pill. */
  index: number
}

function sameBox(a: Box | null, b: Box | null): boolean {
  if (a === null || b === null) return a === b
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height
}

/** The attribute that marks an item the pill can sit under. */
export const INDICATOR_ITEM = 'data-indicator-item'

export interface SlidingIndicatorProps {
  /**
   * The positioned (`relative`) element holding the items. Each item carries
   * `data-indicator-item`; their order is the index order.
   */
  container: RefObject<HTMLElement | null>
  /** The active item's index; `-1` for none (no pill). */
  active: number
  /** The pill's look: its fill, radius, shadow. */
  className?: string
}

/**
 * One pill under the active item of a segmented control or a tab bar, that
 * slides to the next one (spec §5 "Motion": the nav's active pill slides).
 *
 * `domAnimation` has no layout animations, so this measures the active item
 * (`offsetLeft/Top/Width/Height`, again whenever the container or an item
 * resizes) and animates **transform only**: the pill is sized to the new item
 * at once and mounted at the old item's place — `x` there, `scaleX` the old
 * width over the new, from the left — then springs to `x` = new, `scaleX` 1
 * on `indicatorTransition`. Remounting per change (keyed by the index) makes
 * the start a plain `initial`, so there is no imperative animation API.
 *
 * With nothing measured (jsdom, a hidden container) there is no pill at all,
 * and the active item keeps its own fill. The container carries
 * `data-indicator-measured` while the pill is drawn, so the caller's active
 * item can drop its fill with a `group-data-[indicator-measured]:` class —
 * no React state, no flash. Items render after the pill and are `relative`,
 * so they paint over it.
 *
 * Reduced motion: the pill appears at its place (`initial={false}`), no
 * animation and no frame to wait for.
 */
export function SlidingIndicator({ container, active, className }: SlidingIndicatorProps) {
  const reduced = useReducedMotion()
  const [placement, setPlacement] = useState<Placement>({ from: null, to: null, index: active })

  // A passive effect, not a layout one: the container is this component's
  // parent, and a parent's ref is attached only after its children's layout
  // effects have run, so on first mount a layout effect would find no
  // container. The pill therefore appears a frame after first paint (the
  // chosen item draws its own fill until then).
  useEffect(() => {
    const root = container.current
    if (root === null) return

    const measure = () => {
      const items = root.querySelectorAll<HTMLElement>(`[${INDICATOR_ITEM}]`)
      const item = active >= 0 ? items[active] : undefined
      const box: Box | null =
        item !== undefined && item.offsetWidth > 0
          ? {
              left: item.offsetLeft,
              top: item.offsetTop,
              width: item.offsetWidth,
              height: item.offsetHeight,
            }
          : null
      setPlacement((current) => {
        if (current.index === active) {
          // Same item, new size (a font arriving, a resize): no slide.
          return sameBox(current.to, box) ? current : { from: null, to: box, index: active }
        }
        return { from: current.to, to: box, index: active }
      })
      if (box === null) root.removeAttribute('data-indicator-measured')
      else root.setAttribute('data-indicator-measured', '')
    }

    measure()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(measure)
    observer.observe(root)
    for (const item of root.querySelectorAll(`[${INDICATOR_ITEM}]`)) observer.observe(item)
    return () => {
      observer.disconnect()
    }
  }, [container, active])

  const { from, to, index } = placement
  if (to === null) return null

  const initial =
    reduced || from === null || from.width <= 0
      ? false
      : { x: from.left, scaleX: from.width / to.width }

  return (
    <m.span
      key={index}
      aria-hidden
      data-sliding-indicator
      className={cx('pointer-events-none absolute top-0 left-0 origin-left', className)}
      style={{ top: to.top, width: to.width, height: to.height }}
      initial={initial}
      animate={{ x: to.left, scaleX: 1 }}
      transition={indicatorTransition}
    />
  )
}
