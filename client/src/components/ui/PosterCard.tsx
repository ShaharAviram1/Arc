import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Artwork } from '@/components/ui/Artwork'
import { cx, FOCUS_RING } from '@/components/ui/styles'

/** The poster badge's colour: `accent` (new, teal), `dark` (an episode number), `amber` (rewatch). */
export type PosterBadgeTone = 'accent' | 'dark' | 'amber'

const BADGE_TONE: Record<PosterBadgeTone, string> = {
  accent: 'bg-accent text-on-accent',
  // A solid fill, not glass: nothing on a poster blurs.
  dark: 'bg-[rgba(10,15,13,0.78)] text-text',
  amber: 'bg-amber text-[#2a1d00]',
}

export interface PosterCardProps {
  /** Where the card goes — a show page, or the player. The whole card is the link. */
  to: string
  /** Router state for the destination (the player's demand on Home's Ready card). */
  state?: unknown
  /** The show's title, drawn over the foot of the poster. Names the link unless `aria-label` does. */
  title: string
  /** The link's name when it is an action ("Play Frieren episode 7"), not the card's text. */
  'aria-label'?: string
  /** One line under the poster: "Season 2 · 3 episodes ready". */
  sub?: ReactNode
  /** The 2:3 poster; `null` keeps the shape with the placeholder. */
  image: string | null
  /** A short word at the top left: "E9 new", "Rewatch". Always words, never a colour alone. */
  badge?: ReactNode
  /** `dark` by default. */
  badgeTone?: PosterBadgeTone
  /** The card's width class. `w-[156px] sm:w-[176px]` by default (the mock's rail). */
  width?: string
  /** Loads the poster at once (above the fold). */
  eager?: boolean
  className?: string
}

/**
 * A show as a 2:3 poster (mock "Ready to watch"): 16px corners, a badge at
 * the top left, the title in Sora over a scrim at the foot, one quiet line
 * under it. A real `<Link>`, so it opens in a new tab and reads as one link.
 *
 * Under a pointer the poster lifts 2px and grows 2% with a teal-ringed
 * shadow fading in (the CSS `lift` utility: transform and opacity only, hover
 * devices only, nothing under reduced motion).
 */
export function PosterCard({
  to,
  state,
  title,
  'aria-label': ariaLabel,
  sub,
  image,
  badge,
  badgeTone = 'dark',
  width = 'w-[156px] sm:w-[176px]',
  eager = false,
  className,
}: PosterCardProps) {
  return (
    <Link
      to={to}
      state={state}
      aria-label={ariaLabel}
      className={cx('group flex flex-col gap-2.5 rounded-card', width, FOCUS_RING, className)}
    >
      <div className="lift rounded-card">
        <Artwork url={image} shape="key" radius="card" scrim eager={eager} className="w-full">
          {badge === undefined || badge === null ? null : (
            <span
              className={cx(
                'absolute top-2.5 left-2.5 inline-flex h-[26px] items-center rounded-full px-2.5 text-[12px] font-semibold',
                BADGE_TONE[badgeTone],
              )}
            >
              {badge}
            </span>
          )}
          <span className="absolute inset-x-3 bottom-3 line-clamp-3 font-display text-[17px] leading-[1.15] font-bold text-[#f4f8f6]">
            {title}
          </span>
        </Artwork>
      </div>
      {sub === undefined || sub === null ? null : (
        <span className="truncate px-0.5 text-[13px] text-muted">{sub}</span>
      )}
    </Link>
  )
}
