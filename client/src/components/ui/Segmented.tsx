import { useRef, type KeyboardEvent } from 'react'
import {
  INDICATOR_INK_SWAP,
  INDICATOR_ITEM,
  SlidingIndicator,
} from '@/components/ui/SlidingIndicator'
import { cx } from '@/components/ui/styles'

export interface SegmentedOption<T extends string> {
  value: T
  label: string
  /** A count or a hint shown after the label, e.g. a pending total. */
  hint?: string
}

export interface SegmentedProps<T extends string> {
  /** Names the group for assistive tech — "Cour", "Review queue". */
  label: string
  options: readonly SegmentedOption<T>[]
  value: T
  onChange: (value: T) => void
  /** `md` 44px segments (default); `sm` 36px, 44 under a finger (the Show page's season switch). */
  size?: 'sm' | 'md'
  className?: string
}

/** Arrow keys, Home and End: the index a key moves to, or `null` for any other key. */
function nextIndex(key: string, current: number, count: number): number | null {
  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return (current + 1) % count
    case 'ArrowLeft':
    case 'ArrowUp':
      return (current - 1 + count) % count
    case 'Home':
      return 0
    case 'End':
      return count - 1
    default:
      return null
  }
}

/**
 * A segmented control: the season selector on Show, the tabs on Review.
 *
 * Buttons with `aria-pressed` in a labelled group rather than a radio group,
 * because these are filters over content already on the page, not a value
 * being entered into a form. One tab stop: the chosen segment is in the tab
 * order, and the arrow keys (Home, End) choose and focus a neighbour.
 *
 * The chosen segment wears the light pill (light fill, ground ink), which
 * slides from segment to segment (`SlidingIndicator`). Where nothing can be
 * measured the chosen segment draws its own fill instead.
 */
export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  size = 'md',
  className,
}: SegmentedProps<T>) {
  const track = useRef<HTMLDivElement | null>(null)
  const activeIndex = options.findIndex((option) => option.value === value)

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = nextIndex(event.key, index, options.length)
    if (next === null) return
    event.preventDefault()
    const option = options[next]
    if (option === undefined) return
    track.current?.querySelectorAll<HTMLButtonElement>(`[${INDICATOR_ITEM}]`)[next]?.focus()
    if (option.value !== value) onChange(option.value)
  }

  return (
    <div
      role="group"
      aria-label={label}
      // No `position` here: the caller may place the control any way it
      // likes. The positioned element the pill measures against is the
      // inner track.
      className={cx(
        'inline-flex max-w-full overflow-x-auto rounded-full border-[0.5px] border-hairline-strong bg-surface p-1',
        'no-scrollbar',
        className,
      )}
    >
      <div ref={track} className="group/segmented relative flex gap-1">
        <SlidingIndicator
          container={track}
          active={activeIndex}
          className="rounded-full bg-text shadow-[0_2px_10px_rgba(0,0,0,0.25)]"
        />
        {options.map((option, index) => {
          const active = index === activeIndex
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={active}
              tabIndex={active || (activeIndex === -1 && index === 0) ? 0 : -1}
              data-indicator-item=""
              onClick={() => {
                onChange(option.value)
              }}
              onKeyDown={(event) => {
                onKeyDown(event, index)
              }}
              className={cx(
                'relative inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full',
                size === 'sm'
                  ? 'h-9 px-[14px] text-[14px] pointer-coarse:h-11'
                  : 'h-11 px-[18px] text-[15px]',
                // The ink swaps (no interpolation) once the sliding pill is
                // mostly under the label (timed against the pill's slide).
                INDICATOR_INK_SWAP,
                active
                  ? 'bg-text font-semibold text-ground group-data-[indicator-measured]/segmented:bg-transparent'
                  : 'font-medium text-soft hover:text-text',
                // Inset: the scrolling group would clip a ring drawn outside.
                'focus-visible:outline-2 focus-visible:-outline-offset-2',
                // Teal on the light pill is 1.5:1; the deep teal is 5.1:1 there.
                active ? 'focus-visible:outline-deep' : 'focus-visible:outline-accent',
              )}
            >
              {option.label}
              {option.hint === undefined ? null : (
                <span
                  className={cx(
                    'text-[13px] tabular-nums',
                    INDICATOR_INK_SWAP,
                    active ? 'text-[rgba(10,15,13,0.6)]' : 'text-muted',
                  )}
                >
                  {option.hint}
                </span>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )
}
