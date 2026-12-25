import { m } from 'motion/react'
import { EASE_OUT_QUINT, useReducedMotion } from '@/lib/motion'
import { CONTAINING_BLOCK, cx } from '@/components/ui/styles'

export interface ProgressBarProps {
  /**
   * How far along, 0–1. Clamped; a non-finite value draws an empty bar.
   * `null` means "under way, amount unknown" (preparing): no `aria-valuenow`.
   */
  value: number | null | undefined
  /** Names the bar for a screen reader: "Arriving: The Apothecary Diaries, episode 4". */
  label?: string
  /** Or the id of the element that names it. */
  labelledBy?: string
  /** What a screen reader says for the value instead of a percentage: "62%, 6 minutes left". */
  valueText?: string
  /** `default` draws the fill; `arriving` adds a band of light crossing it. */
  variant?: 'default' | 'arriving'
  /** The fill's colour: `accent` (default), `amber`, `muted`. */
  tone?: 'accent' | 'amber' | 'muted'
  /** `thin` 4px, flush under a still (default); `md` 6px and round, in panels. */
  size?: 'thin' | 'md'
  /**
   * Grow from empty on mount (default). Pass `false` for a bar shown from a
   * cached answer on first paint, which must appear at once (spec §5 "Motion").
   */
  grow?: boolean
  className?: string
}

const TONE: Record<NonNullable<ProgressBarProps['tone']>, string> = {
  accent: 'bg-accent',
  amber: 'bg-amber',
  muted: 'bg-soft',
}

const GROW = { duration: 0.7, ease: EASE_OUT_QUINT } as const

/** Clamps to 0–1; `null` (unknown) passes through. */
function clamp(value: number | null | undefined): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(Math.max(value, 0), 1)
}

/**
 * A progress bar: playback on a still, an episode arriving, a device's share.
 *
 * `role="progressbar"` with `aria-valuemin`/`max` 0–100 and the rounded
 * percentage as `aria-valuenow` (none when the amount is unknown). The fill
 * is drawn with `transform: scaleX(value)` from the left — never `width` —
 * and springs to its value on mount and on every change (Motion, ease-out
 * quint). The track clips it, so the round end stays round.
 *
 * Reduced motion: the fill is at its value from the first frame.
 */
export function ProgressBar({
  value,
  label,
  labelledBy,
  valueText,
  variant = 'default',
  tone = 'accent',
  size = 'thin',
  grow = true,
  className,
}: ProgressBarProps) {
  const reduced = useReducedMotion()
  const clamped = clamp(value)
  const scale = clamped ?? 0
  const percent = clamped === null ? undefined : Math.round(clamped * 100)

  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-labelledby={labelledBy}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-valuetext={valueText}
      data-variant={variant}
      className={cx(
        // Not `relative`: a caller may lay the bar flush with `absolute`.
        'w-full overflow-hidden',
        CONTAINING_BLOCK,
        size === 'thin'
          ? 'h-1 bg-[rgba(255,255,255,0.18)]'
          : 'h-1.5 rounded-full bg-[rgba(255,255,255,0.1)]',
        className,
      )}
    >
      <m.div
        data-progress-fill
        className={cx('absolute inset-0 origin-left', TONE[tone])}
        initial={grow && !reduced ? { scaleX: 0 } : false}
        animate={{ scaleX: scale }}
        transition={GROW}
      >
        {variant === 'arriving' && clamped !== null ? (
          <span aria-hidden data-shimmer className="shimmer absolute inset-0" />
        ) : null}
      </m.div>
      {variant === 'arriving' && clamped === null ? (
        // Under way, amount unknown: the light crosses the empty track.
        <span aria-hidden data-shimmer className="shimmer absolute inset-0 opacity-50" />
      ) : null}
    </div>
  )
}
