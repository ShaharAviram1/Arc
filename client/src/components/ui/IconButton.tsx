import type { ButtonHTMLAttributes, ReactNode } from 'react'
import {
  iconButtonClass,
  type IconButtonSize,
  type IconButtonVariant,
} from '@/components/ui/styles'

export type { IconButtonSize, IconButtonVariant }

export interface IconButtonProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'aria-label' | 'aria-pressed' | 'children'
> {
  /**
   * What the button does, for a screen reader and the tooltip-less touch
   * world — required, because the glyph alone names nothing. When a `badge`
   * carries information (a count), the label must say it too.
   */
  label: string
  /** The glyph: an inline SVG or a character, `currentColor`, decorative. */
  icon: ReactNode
  /** `glass` (default), `solid`, `ghost`, `primary`. */
  variant?: IconButtonVariant
  /** `md` 44px (default), `lg` 48px, `xl` 60px. Never under 44. */
  size?: IconButtonSize
  /** A toggle, and whether it is on (`aria-pressed`). Omit for an ordinary button. */
  pressed?: boolean
  /**
   * A small mark at the top right: `true` for a dot, a number or a short
   * string for a count. Hidden from assistive tech; `label` carries the news.
   */
  badge?: boolean | number | string
}

/**
 * A round control carrying one glyph: the player's transport and top bar,
 * the downloads button, a row's ✕. At least 44px, glass by default, with the
 * same press and hover as `Button`.
 */
export function IconButton({
  label,
  icon,
  variant = 'glass',
  size = 'md',
  pressed,
  badge,
  className,
  type = 'button',
  ...rest
}: IconButtonProps) {
  const showBadge = badge !== undefined && badge !== false && badge !== ''
  return (
    <button
      {...rest}
      type={type}
      aria-label={label}
      aria-pressed={pressed}
      className={iconButtonClass(variant, size, className, { pressed })}
    >
      <span aria-hidden className="flex items-center justify-center">
        {icon}
      </span>
      {showBadge ? (
        <span
          aria-hidden
          data-badge
          className={
            badge === true
              ? 'absolute top-1.5 right-1.5 h-2.5 w-2.5 rounded-full bg-accent ring-2 ring-ground'
              : 'absolute -top-0.5 -right-0.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-accent px-1 text-[11px] font-bold text-on-accent tabular-nums ring-2 ring-ground'
          }
        >
          {badge === true ? null : badge}
        </span>
      ) : null}
    </button>
  )
}
