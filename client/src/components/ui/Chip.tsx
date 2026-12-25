import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { chipClass, chipToneClass, type ChipSize, type ChipTone } from '@/components/ui/styles'

export type { ChipSize, ChipTone }

/** A filter chip: a toggle over content already on the page. */
export interface FilterChipProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'aria-pressed'
> {
  /** Whether this is the filter currently applied. */
  active?: boolean
  tone?: undefined
}

/** A state chip: a label saying what state something is in. Not a control. */
export interface StateChipProps {
  /** The state; its colour, and for `arriving` the shimmer. */
  tone: ChipTone
  /**
   * The words for the state — required, so a state is never told by colour
   * alone: "Ready", "Arriving · 62%", "Airs Friday".
   */
  children: ReactNode
  /** A glyph before the words (the score's star), decorative. */
  icon?: ReactNode
  /** `sm` 28px (default) or `md` 30px. */
  size?: ChipSize
  className?: string
  /** Read by a screen reader instead of the visible words, when those are terse. */
  'aria-label'?: string
  /** A tooltip with the longer reason behind the state (a MAL write's note). */
  title?: string
}

export type ChipProps = FilterChipProps | StateChipProps

/**
 * A chip, in one of two roles.
 *
 * **Filter** (no `tone`) — genres on Search, list statuses on My List, the
 * tabs on Admin and Review: a 44px pill `<button>` with `aria-pressed`, the
 * light pill when on. `aria-pressed` rather than a radio group: the chips are
 * toggles over a list already on screen, and "pressed" is the truthful
 * description of a filter that is on.
 *
 * **State** (`tone` given) — an episode's or a show's state: a 28–30px pill
 * `<span>` in the tone's colour, always with words. `arriving` carries a band
 * of light crossing it (CSS, `translateX` only; off under reduced motion).
 */
export function Chip(props: ChipProps) {
  if (props.tone !== undefined) {
    const { tone, children, icon, size = 'sm', className, 'aria-label': ariaLabel, title } = props
    return (
      <span
        data-tone={tone}
        title={title}
        aria-label={ariaLabel}
        role={ariaLabel === undefined ? undefined : 'img'}
        className={chipToneClass(tone, size, className)}
      >
        {tone === 'arriving' ? (
          <span aria-hidden data-shimmer className="shimmer absolute inset-0 -z-10 opacity-40" />
        ) : null}
        {icon === undefined ? null : (
          <span aria-hidden className="flex items-center">
            {icon}
          </span>
        )}
        {children}
      </span>
    )
  }

  const { active = false, className, type = 'button', children, tone, ...rest } = props
  void tone
  return (
    <button {...rest} type={type} aria-pressed={active} className={chipClass(active, className)}>
      {children}
    </button>
  )
}
