import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { buttonClass, type ButtonSize, type ButtonVariant } from '@/components/ui/styles'

export type { ButtonSize, ButtonVariant }

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-pressed'> {
  /**
   * `secondary` (the glass pill) by default; `primary` is the teal pill, one
   * action a screen; `ghost` is quiet; `chip` and `danger` are toolbar sizes.
   */
  variant?: ButtonVariant
  /** `sm` 36px (44 under a finger), `md` 44px, `lg` 48px; each variant has a default. */
  size?: ButtonSize
  /** Rendered before the label — a `PlayGlyph`, a count, an icon. */
  iconLeft?: ReactNode
  /** Rendered after the label — a chevron, a count. */
  iconRight?: ReactNode
  /**
   * A toggle, and whether it is on. Sets `aria-pressed` (so a screen reader
   * announces the state the look is showing) and the pressed treatment from
   * `styles`. Omit it entirely for an ordinary button: `aria-pressed` on
   * something that does not stay pressed is a lie about the control.
   */
  pressed?: boolean
}

/**
 * Every button in Arc: a fully round pill in five dresses, with press
 * feedback (a 0.97 scale, CSS, motion-safe only) and a hover that brightens
 * through an overlay's opacity.
 *
 * `type` defaults to `button` because the common mistake it prevents — a
 * control inside a form quietly submitting it — is a behaviour bug, not a
 * styling one. Anything that needs to be a link (`<Link>`, `<a>`) uses
 * `buttonClass` instead; there is no `as` prop, since a link that is not a
 * link is worse than two call sites.
 */
export function Button({
  variant = 'secondary',
  size,
  iconLeft,
  iconRight,
  className,
  type = 'button',
  pressed,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      aria-pressed={pressed}
      className={buttonClass(variant, className, { pressed, size })}
    >
      {iconLeft}
      {children}
      {iconRight}
    </button>
  )
}

/**
 * The play triangle, drawn in borders rather than shipped as an icon: a CSS
 * triangle inherits `currentColor`, so it is dark ink on the teal pill and
 * white on a glass one without a second asset.
 */
export function PlayGlyph() {
  return (
    <span
      aria-hidden
      className="inline-block h-0 w-0 border-y-[6px] border-l-[9px] border-y-transparent border-l-current"
    />
  )
}
