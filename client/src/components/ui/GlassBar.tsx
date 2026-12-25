import type { HTMLAttributes, ReactNode } from 'react'
import { cx, GLASS_BAR } from '@/components/ui/styles'

export interface GlassBarProps extends HTMLAttributes<HTMLElement> {
  /** The element: `div` (default), `header`, `nav`, `footer`, `section`. */
  as?: 'div' | 'header' | 'nav' | 'footer' | 'section'
  /** `pill` (default): fully round, the top bar and the player's strips. `card`: 18px corners, the player's next-up card. */
  shape?: 'pill' | 'card'
  children?: ReactNode
}

/**
 * A floating bar of glass: the see-through surface, a 20px backdrop blur, the
 * strong hairline and the bar's shadow (`GLASS_BAR`). The shell's top bar and
 * the player's chrome are made of it.
 *
 * Layout is the caller's (flex, gaps, padding, position); this is only the
 * material. Keep blurred layers from stacking over a playing video — that is
 * the iPad's main cost (architecture §3).
 */
export function GlassBar({
  as: Element = 'div',
  shape = 'pill',
  className,
  children,
  ...rest
}: GlassBarProps) {
  return (
    <Element
      {...rest}
      className={cx(GLASS_BAR, shape === 'pill' ? 'rounded-full' : 'rounded-tile', className)}
    >
      {children}
    </Element>
  )
}
