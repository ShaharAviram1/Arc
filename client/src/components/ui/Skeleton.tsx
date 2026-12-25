import { cx, POSTER_GRID } from '@/components/ui/styles'

/**
 * The shapes a page can be waiting for. A skeleton is the shape of the thing
 * that is coming, not a spinner: it tells you the page is a shelf of tiles
 * before the tiles arrive, and it does not move the layout when they do.
 */
export type SkeletonShape = 'hero' | 'tile' | 'key' | 'grid' | 'row' | 'text'

export interface SkeletonProps {
  /**
   * `key` (a rail of 2:3 cards) by default; `tile` a rail of 16:9 cards;
   * `grid` the poster grid (`POSTER_GRID`: poster, title, the status pill);
   * `row` a list; `hero` the 21:9 frame; `text` lines.
   */
  shape?: SkeletonShape
  /** How many to draw. Ignored by `hero`, which is always one. */
  count?: number
  /**
   * What a screen reader is told while this is on screen. One live region per
   * skeleton block; pass `null` for a second block on a page that already has
   * one, so the page does not announce "loading" three times.
   */
  label?: string | null
  className?: string
}

/**
 * The raised surface with a soft band of light sweeping across it (the CSS
 * `skeleton-sweep` utility: `translateX` on a pseudo-element; still under
 * reduced motion).
 */
const SWEEP = 'skeleton-sweep'

/** One placeholder block. */
function Block({ className }: { className?: string }) {
  return <div aria-hidden data-skeleton-block className={cx(SWEEP, className)} />
}

/** A tile-shaped skeleton: the artwork, then the title and meta lines. */
function Tile({ aspect, radius }: { aspect: string; radius: string }) {
  return (
    <div className="w-full">
      <Block className={cx(aspect, radius, 'w-full')} />
      <Block className="mt-2.5 h-3.5 w-4/5 rounded-thumb" />
      <Block className="mt-1.5 h-3 w-1/2 rounded-thumb" />
    </div>
  )
}

/**
 * Loading, in the shape of what is loading, with a sweep of light (M22)
 * rather than a pulse.
 *
 * `role="status"` with a visually hidden sentence, because the blocks
 * themselves are `aria-hidden`: a screen reader has nothing to read in a
 * pulsing rectangle, and "loading" said once is the whole message.
 */
export function Skeleton({
  shape = 'key',
  count = 1,
  label = 'Loading…',
  className,
}: SkeletonProps) {
  const items = Array.from({ length: shape === 'hero' ? 1 : Math.max(1, count) }, (_, i) => i)

  const body =
    shape === 'hero' ? (
      <Block className="aspect-[21/9] w-full rounded-hero" />
    ) : shape === 'text' ? (
      <div className="flex flex-col gap-2">
        {items.map((i) => (
          <Block key={i} className="h-3.5 w-full max-w-[52ch] rounded-thumb" />
        ))}
      </div>
    ) : shape === 'row' ? (
      <div className="flex flex-col gap-0.5">
        {items.map((i) => (
          <Block key={i} className="h-[72px] w-full rounded-row" />
        ))}
      </div>
    ) : shape === 'grid' ? (
      <div data-skeleton-grid className={POSTER_GRID}>
        {items.map((i) => (
          <div key={i}>
            <Block className="aspect-[2/3] w-full rounded-card" />
            <Block className="mt-2.5 h-3 w-1/2 rounded-thumb" />
            <Block className="mt-2.5 h-11 w-full rounded-full" />
          </div>
        ))}
      </div>
    ) : shape === 'tile' ? (
      <div className="flex gap-4 overflow-hidden">
        {items.map((i) => (
          <div key={i} className="w-[260px] shrink-0 sm:w-[316px]">
            <Tile aspect="aspect-[16/9]" radius="rounded-card" />
          </div>
        ))}
      </div>
    ) : (
      <div className="flex gap-4 overflow-hidden">
        {items.map((i) => (
          <div key={i} className="w-[156px] shrink-0 sm:w-[176px]">
            <Tile aspect="aspect-[2/3]" radius="rounded-card" />
          </div>
        ))}
      </div>
    )

  if (label === null) {
    return (
      <div aria-hidden className={className}>
        {body}
      </div>
    )
  }

  return (
    <div role="status" className={className}>
      <span className="sr-only">{label}</span>
      {body}
    </div>
  )
}
