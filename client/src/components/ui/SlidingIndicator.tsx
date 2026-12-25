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

function sameBox(a: Box | null, b: Box | null): boolean {
  if (a === null || b === null) return a === b
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height
}

/** The attribute that marks an item the pill can sit under. */
export const INDICATOR_ITEM = 'data-indicator-item'

/**
 * The label ink's swap, for the items under a sliding pill: an instant
 * colour change (`duration-0`, nothing interpolated) 40 ms after the choice.
 * Tied to `indicatorTransition` (240 ms, ease-out quint): by 40 ms the pill
 * has covered about 60 % of its travel, so each label is dark only while the
 * pill is mostly under it and light only while it mostly is not — the window
 * where ink and pill disagree is a few frames, not the whole slide.
 */
export const INDICATOR_INK_SWAP = 'transition-[color] delay-[40ms] duration-0'

export interface SlidingIndicatorProps {
  /**
   * The positioned (`relative`) element holding the items — an inner track,
   * never an element a page positions itself. Each item carries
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
 * (`offsetLeft/Top/Width/Height`) and animates **only `x`**: the pill takes
 * the new item's size at once and slides there on `indicatorTransition`. Its
 * round ends never squash (no `scaleX`), and because the element is kept
 * rather than remounted, a change mid-slide continues from where the pill is.
 *
 * Measured again whenever the container or an item resizes
 * (`ResizeObserver`) and whenever items are added or removed
 * (`MutationObserver`, which also starts observing the new items).
 *
 * With nothing measured (jsdom, a hidden container) there is no pill, and
 * the active item keeps its own fill: the container carries
 * `data-indicator-measured` while the pill is drawn, so the item can drop its
 * fill with a `group-data-[indicator-measured]:` class. Items render after
 * the pill and are `relative`, so they paint over it.
 *
 * Reduced motion: a plain element placed at its item — no animation and no
 * frame to wait for.
 */
export function SlidingIndicator({ container, active, className }: SlidingIndicatorProps) {
  const reduced = useReducedMotion()
  const [box, setBox] = useState<Box | null>(null)

  // A passive effect, not a layout one: the container is this component's
  // parent, and a parent's ref is attached only after its children's layout
  // effects have run, so on first mount a layout effect would find no
  // container. The pill therefore appears a frame after first paint (the
  // chosen item draws its own fill until then).
  useEffect(() => {
    const root = container.current
    if (root === null) return

    const items = () => root.querySelectorAll<HTMLElement>(`[${INDICATOR_ITEM}]`)

    const measure = () => {
      const item = active >= 0 ? items()[active] : undefined
      const next: Box | null =
        item !== undefined && item.offsetWidth > 0
          ? {
              left: item.offsetLeft,
              top: item.offsetTop,
              width: item.offsetWidth,
              height: item.offsetHeight,
            }
          : null
      setBox((current) => (sameBox(current, next) ? current : next))
      if (next === null) root.removeAttribute('data-indicator-measured')
      else root.setAttribute('data-indicator-measured', '')
    }

    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    const observeAll = () => {
      if (resize === null) return
      resize.observe(root)
      for (const item of items()) resize.observe(item)
    }
    const mutation =
      typeof MutationObserver === 'function'
        ? new MutationObserver(() => {
            observeAll()
            measure()
          })
        : null

    measure()
    observeAll()
    mutation?.observe(root, { childList: true })
    return () => {
      resize?.disconnect()
      mutation?.disconnect()
    }
  }, [container, active])

  if (box === null) return null

  const shared = {
    'aria-hidden': true,
    'data-sliding-indicator': '',
    className: cx('pointer-events-none absolute top-0 left-0', className),
  } as const

  if (reduced) {
    return (
      <span
        {...shared}
        style={{
          top: box.top,
          width: box.width,
          height: box.height,
          transform: `translateX(${String(box.left)}px)`,
        }}
      />
    )
  }

  return (
    <m.span
      {...shared}
      style={{ top: box.top, width: box.width, height: box.height }}
      initial={false}
      animate={{ x: box.left }}
      transition={indicatorTransition}
    />
  )
}
