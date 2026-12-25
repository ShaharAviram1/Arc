import { Children, isValidElement, type ReactNode } from 'react'
import { AnimatePresence, m } from 'motion/react'
import { staggerChild, useReducedMotion } from '@/lib/motion'
import { cx } from '@/components/ui/styles'

export interface StaggerProps {
  children: ReactNode
  /**
   * The list element: `div` (default), `ul`, `ol` (items are `li`), or
   * `none` — just the items, for a parent that is already the container (a
   * `Rail`'s scroller).
   */
  as?: 'div' | 'ul' | 'ol' | 'none'
  /**
   * Enter in a wave (default). Pass `false` when the content came from a
   * cached answer and is on the first paint: it must appear at once (spec §5
   * "Motion"); later items added to the list still enter.
   */
  appear?: boolean
  className?: string
  /** Classes for every item wrapper (a rail's `shrink-0 snap-start`, a grid cell). */
  itemClassName?: string
}

/**
 * Enters its children in a short wave: each rises 8px out of transparency,
 * 40ms after the one before, capped at six steps so a long list is in within
 * about a third of a second (`staggerChild` in `lib/motion.ts`). Every child
 * is wrapped in one item element, keyed by the child's own key.
 *
 * Nothing waits on it: items are in the DOM and clickable from the first
 * frame. Reduced motion, or `appear={false}`: no entrance at all.
 */
export function Stagger({
  children,
  as = 'div',
  appear = true,
  className,
  itemClassName,
}: StaggerProps) {
  const reduced = useReducedMotion()
  const initial = reduced ? false : 'hidden'
  const items = Children.toArray(children).map((child, index) => {
    const key = isValidElement(child) && child.key !== null ? child.key : index
    const shared = {
      'data-stagger-item': '',
      custom: index,
      variants: staggerChild,
      initial,
      animate: 'visible',
      className: itemClassName,
    } as const
    return as === 'div' || as === 'none' ? (
      <m.div key={key} {...shared}>
        {child}
      </m.div>
    ) : (
      <m.li key={key} {...shared}>
        {child}
      </m.li>
    )
  })

  // `initial={false}` on the presence skips the entrance of the items that are
  // there on the first render only; items added later still enter.
  const wave = <AnimatePresence initial={appear}>{items}</AnimatePresence>
  if (as === 'none') return wave
  if (as === 'ul') return <ul className={cx(className)}>{wave}</ul>
  if (as === 'ol') return <ol className={cx(className)}>{wave}</ol>
  return <div className={cx(className)}>{wave}</div>
}
