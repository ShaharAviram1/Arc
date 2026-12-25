import { useId, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Artwork } from '@/components/ui/Artwork'
import { CARD_CLASS, cx, FOCUS_RING } from '@/components/ui/styles'

/** A panel with a heading: "On this device", "Asked for on demand". */
export interface SideCardPanelProps {
  to?: undefined
  /** The heading. Names the section. */
  title: string
  /** The heading's level; 2 by default. */
  headingLevel?: 2 | 3
  /** Right of the heading — a count, a small action. */
  action?: ReactNode
  children?: ReactNode
  className?: string
}

/** A whole card that goes somewhere: "Next season". */
export interface SideCardLinkProps {
  /** Where it goes. The whole card is the link. */
  to: string
  /** A small line above the title: "Next season". */
  eyebrow?: ReactNode
  title: string
  /** A line under the title: "Announced · no date yet". */
  sub?: ReactNode
  /** A 2:3 poster at the left; `null` for the placeholder, omit for none. */
  image?: string | null
  className?: string
}

export type SideCardProps = SideCardPanelProps | SideCardLinkProps

/**
 * A card beside the main column (mock Show page, "Arriving now" on Home):
 * the surface, a hairline, 20px corners.
 *
 * Without `to`, a `<section>` (a region) named by its Sora heading, holding whatever the
 * page puts in it. With `to`, one link with an optional poster, an eyebrow,
 * a title and a line under it, lifting under a pointer.
 */
export function SideCard(props: SideCardProps) {
  const headingId = useId()
  if (props.to !== undefined) {
    const { to, eyebrow, title, sub, image, className } = props
    return (
      <Link
        to={to}
        className={cx('lift flex items-center gap-4 p-4', CARD_CLASS, FOCUS_RING, className)}
      >
        {image === undefined ? null : (
          <Artwork url={image} shape="thumb" radius="art" className="w-16 shrink-0" />
        )}
        <span className="flex min-w-0 flex-col gap-0.5">
          {eyebrow === undefined ? null : <span className="text-[13px] text-muted">{eyebrow}</span>}
          <span className="font-semibold text-text">{title}</span>
          {sub === undefined ? null : <span className="text-[13px] text-muted">{sub}</span>}
        </span>
      </Link>
    )
  }

  const { title, headingLevel = 2, action, children, className } = props
  const Heading = headingLevel === 3 ? 'h3' : 'h2'
  return (
    <section
      aria-labelledby={headingId}
      className={cx('flex flex-col gap-3 p-5', CARD_CLASS, className)}
    >
      <div className="flex items-center justify-between gap-3">
        <Heading id={headingId} className="m-0 font-display text-[18px] font-semibold text-text">
          {title}
        </Heading>
        {action}
      </div>
      {children}
    </section>
  )
}
