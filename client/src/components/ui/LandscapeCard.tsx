import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Artwork } from '@/components/ui/Artwork'
import { ProgressBar } from '@/components/ui/ProgressBar'
import { cx, FOCUS_RING } from '@/components/ui/styles'

export interface LandscapeCardProps {
  /** Where the card goes — usually the player. The whole card is the link. */
  to: string
  /** Router state for the destination (the player's demand on Home's Continue card). */
  state?: unknown
  /** The show's title. Names the link with `sub` unless `aria-label` does. */
  title: string
  /** The link's name when it is an action ("Resume Frieren episode 7"), not the card's text. */
  'aria-label'?: string
  /** One line under it: "S2 E8 · 9 min left". Say the progress here in words. */
  sub?: ReactNode
  /** The 16:9 still; `null` keeps the shape with the placeholder. */
  image: string | null
  /**
   * The picture itself when a plain still will not do (Home's wash around a
   * poster); it fills the 16:9 frame and the play mark and progress sit on
   * it. `image` is then unused.
   */
  art?: ReactNode
  /** Playback progress, 0–1; drawn flush to the foot of the still. Omit for none. */
  progress?: number | null
  /** Grow the progress from empty on mount (default); `false` on a cached first paint. */
  growProgress?: boolean
  /** A state chip or a badge over the still's top left. */
  badge?: ReactNode
  /** Show the round play mark over the still (default). */
  play?: boolean
  /** The card's width class. `w-[260px] sm:w-[316px]` by default. */
  width?: string
  eager?: boolean
  className?: string
}

/**
 * An episode as a 16:9 card (mock "Continue watching"): the still with a
 * round play mark at its foot and the progress flush under it, then the title
 * and one line, on the surface with a hairline and 16px corners. A real
 * `<Link>`; lifts under a pointer (`lift`).
 *
 * The bar inside is decorative (`aria-hidden`): inside a link it would be
 * read into the link's name, so `sub` carries the progress in words.
 */
export function LandscapeCard({
  to,
  title,
  sub,
  state,
  'aria-label': ariaLabel,
  image,
  art,
  progress,
  growProgress = true,
  badge,
  play = true,
  width = 'w-[260px] sm:w-[316px]',
  eager = false,
  className,
}: LandscapeCardProps) {
  const showProgress = typeof progress === 'number' && progress > 0
  const overlay = (
    <>
      {badge === undefined || badge === null ? null : (
        <span className="absolute top-2.5 left-2.5">{badge}</span>
      )}
      {play ? (
        <span
          aria-hidden
          data-play-mark
          className="absolute bottom-3.5 left-3 flex h-10 w-10 items-center justify-center rounded-full bg-[rgba(10,15,13,0.7)] text-text"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
            <path d="M6 3.5v17l14-8.5z" />
          </svg>
        </span>
      ) : null}
      {showProgress ? (
        <span aria-hidden className="absolute inset-x-0 bottom-0">
          <ProgressBar value={progress} grow={growProgress} />
        </span>
      ) : null}
    </>
  )
  return (
    <Link
      to={to}
      state={state}
      aria-label={ariaLabel}
      className={cx('lift block rounded-card', width, FOCUS_RING, className)}
    >
      <div className="flex flex-col overflow-hidden rounded-card border-[0.5px] border-hairline bg-surface">
        {art === undefined ? (
          <Artwork
            url={image}
            shape="still"
            radius="none"
            eager={eager}
            className="w-full border-0"
          >
            {overlay}
          </Artwork>
        ) : (
          <span className="relative block">
            {art}
            {overlay}
          </span>
        )}
        <span className="flex flex-col gap-1 px-3.5 pt-3 pb-3.5">
          <span className="truncate font-semibold text-text">{title}</span>
          {sub === undefined || sub === null ? null : (
            <span className="flex min-w-0 items-center gap-2 text-[13px] text-muted">{sub}</span>
          )}
        </span>
      </div>
    </Link>
  )
}
