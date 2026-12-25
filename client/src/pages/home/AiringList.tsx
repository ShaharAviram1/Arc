import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Artwork, CARD_CLASS, Chip, cx, FOCUS_RING, Stagger, type ChipTone } from '@/components/ui'
import { keyVisual } from '@/lib/anime'
import { WEEKDAY_LABELS } from '@/lib/schedule'
import {
  airsText,
  availability,
  type Appointment,
  type Availability,
  type Holdings,
} from '@/pages/home/airing'

/** The list's heading. */
export const AIRING_TITLE = 'Airing this week'

/** The chip for an availability: its tone and its words. */
function availabilityChip(
  row: Appointment,
  state: Availability,
): { tone: ChipTone; text: string } | null {
  switch (state) {
    case 'watched':
      return { tone: 'watched', text: 'Watched' }
    case 'ready':
      return { tone: 'ready', text: 'Ready' }
    case 'arriving':
      return { tone: 'arriving', text: 'Arriving' }
    case 'airs':
      return { tone: row.tonight ? 'airing' : 'soon', text: airsText(row) }
    default:
      return null
  }
}

function AiringRow({ row, held }: { row: Appointment; held: Holdings }) {
  const chip = availabilityChip(row, availability(row, held))

  return (
    <Link
      to={`/anime/${String(row.anime.id)}`}
      className={cx(
        // A grid, so a phone can give the chip a line of its own under the
        // episode while the day and the poster span both lines.
        'grid min-h-16 grid-cols-[72px_36px_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 px-4 py-2.5 transition-colors duration-200 hover:bg-surface-hover',
        'sm:grid-cols-[92px_36px_minmax(0,1fr)_auto] sm:gap-x-4 sm:px-5',
        FOCUS_RING,
      )}
    >
      <span className="flex flex-col max-sm:row-span-2">
        <span
          className={cx(
            'flex items-center gap-1.5 text-[12px] font-semibold tracking-[0.04em] uppercase',
            row.tonight ? 'text-amber' : 'text-muted',
          )}
        >
          {row.tonight ? (
            <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber" />
          ) : null}
          <span className="truncate">
            {row.tonight ? 'Tonight' : (WEEKDAY_LABELS[row.weekday] ?? '')}
          </span>
        </span>
        <span className="text-[15px] font-semibold text-text tabular-nums">{row.time}</span>
      </span>

      <Artwork url={keyVisual(row.anime)} shape="thumb" className="w-9 max-sm:row-span-2" />

      <span className="flex min-w-0 flex-col">
        <span className="truncate font-semibold text-text">{row.anime.title.preferred}</span>
        <span className="truncate text-[13px] text-muted">
          {row.number === null ? 'Next episode' : `Episode ${String(row.number)}`}
        </span>
      </span>

      {chip === null ? null : (
        <Chip tone={chip.tone} className="justify-self-start sm:justify-self-end">
          {chip.text}
        </Chip>
      )}
    </Link>
  )
}

export interface AiringListProps {
  rows: Appointment[]
  /** What Home already knows is ready or on its way, by episode. */
  held: Holdings
  /** Whether the rows rise in (`useEntrance`). */
  enter: boolean
  /** Right of the heading: the way to the full schedule. */
  action?: ReactNode
}

/**
 * Airing this week (M22; FR-W1 as amended): the viewer's appointments, one
 * row each — the day and the time, the poster, the show and the episode, and
 * one **availability** chip: Ready, Arriving, "Airs Fri 18:00" or Watched.
 * Never how Arc is getting the file (decision 5): that is the Arriving now
 * panel beside it, and the show page.
 */
export function AiringList({ rows, held, enter, action }: AiringListProps) {
  return (
    <section className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <h2 className="font-display text-[22px] leading-tight font-semibold tracking-[-0.01em] text-text">
          {AIRING_TITLE}
        </h2>
        {action}
      </div>
      <Stagger
        as="ul"
        appear={enter}
        className={cx('flex flex-col overflow-hidden', CARD_CLASS)}
        itemClassName="border-b-[0.5px] border-hairline last:border-b-0"
      >
        {rows.map((row) => (
          <AiringRow key={`${String(row.weekday)}:${String(row.anime.id)}`} row={row} held={held} />
        ))}
      </Stagger>
    </section>
  )
}
