import { useId } from 'react'
import { Link } from 'react-router-dom'
import { CARD_CLASS, Chip, cx, FOCUS_RING, ProgressBar, Stagger } from '@/components/ui'
import { arrivingPhase, type ArrivingEntry, type OpenCount } from '@/lib/schedule'

/** The panel's heading, and the region's name. */
export const ARRIVING_TITLE = 'Arriving now'

/** "62%" from 0–1. */
function percent(value: number): string {
  return `${String(Math.round(Math.min(Math.max(value, 0), 1) * 100))}%`
}

/** "12 seeders" / "1 seeder". */
function seedersText(count: number): string {
  return `${String(count)} seeder${count === 1 ? '' : 's'}`
}

/**
 * What a row says at its right: "62% · 12 seeders" while downloading,
 * "Preparing" (with its share when the prepare step reports one) and
 * "Searching". The phase is always in words; the bar never says it alone.
 */
function arrivingNote(entry: ArrivingEntry): string {
  const phase = arrivingPhase(entry.state)
  if (phase === 'searching') return 'Searching'
  const parts: string[] = []
  if (phase === 'preparing') {
    parts.push('Preparing')
    if (entry.progress !== null) parts.push(percent(entry.progress))
  } else {
    parts.push(entry.progress === null ? 'Downloading' : percent(entry.progress))
    if (entry.seeders !== null) parts.push(seedersText(entry.seeders))
  }
  return parts.join(' · ')
}

/** "2 of 3 on demand", or "2 on demand" where the admin set no cap (0). */
function countText(count: OpenCount, noun: string): string {
  return count.max > 0
    ? `${String(count.open)} of ${String(count.max)} ${noun}`
    : `${String(count.open)} ${noun}`
}

function ArrivingRow({ entry }: { entry: ArrivingEntry }) {
  const labelId = useId()
  const phase = arrivingPhase(entry.state)
  const note = arrivingNote(entry)
  const title = entry.anime.title.preferred
  const episode = `Episode ${String(entry.episode.number)}`

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-3">
        <Link
          id={labelId}
          to={`/anime/${String(entry.anime.id)}`}
          className={cx(
            'min-w-0 truncate rounded-thumb font-semibold text-text hover:text-accent-bright',
            FOCUS_RING,
          )}
        >
          {title} <span className="font-normal text-muted">· {episode}</span>
        </Link>
        <span className="shrink-0 text-[13px] whitespace-nowrap text-muted tabular-nums">
          {note}
        </span>
      </div>

      {phase === 'searching' ? null : (
        <ProgressBar
          value={entry.progress}
          variant="arriving"
          size="md"
          labelledBy={labelId}
          valueText={note}
        />
      )}

      {entry.demanded || entry.kept ? (
        <div className="flex flex-wrap gap-1.5">
          {entry.demanded ? <Chip tone="demand">On demand</Chip> : null}
          {entry.kept ? <Chip tone="on-device">Kept</Chip> : null}
        </div>
      ) : null}
    </div>
  )
}

export interface ArrivingPanelProps {
  /** The rows, in the server's order (downloading furthest first, then preparing, then searching). */
  entries: ArrivingEntry[]
  /** The viewer's open demands against the cap (FR-A14), when the server sent them. */
  demand?: OpenCount | null
  /** The viewer's open keeps against the cap (FR-A17), when the server sent them. */
  keep?: OpenCount | null
  /** Whether the rows rise in and the bars grow (`useEntrance`). */
  enter: boolean
}

/**
 * Arriving now (M22, FR-W1, FR-A14, FR-A17): the episodes the viewer has a
 * live want on that are being searched for, downloaded or prepared — the one
 * place on Home that says what Arc is doing about a file, which is why the
 * Airing this week chips never do.
 *
 * One row per episode: the show and the episode (a link to the show page),
 * the phase in words at the right, a bar with the arriving shimmer while it
 * downloads or is prepared (no bar while searching: there is no number to
 * draw), and small "On demand" / "Kept" chips for the viewer's own demand and
 * keep. Under the rows, the open demands and keeps against their caps.
 *
 * Absent when there is nothing arriving — the caller does not mount it.
 */
export function ArrivingPanel({ entries, demand, keep, enter }: ArrivingPanelProps) {
  const headingId = useId()
  const counts = [
    demand != null && demand.open > 0 ? countText(demand, 'on demand') : null,
    keep != null && keep.open > 0 ? countText(keep, 'kept') : null,
  ].filter((text): text is string => text !== null)

  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-4">
      <h2
        id={headingId}
        className="font-display text-[22px] leading-tight font-semibold tracking-[-0.01em] text-text"
      >
        {ARRIVING_TITLE}
      </h2>
      <div className={cx('flex flex-col gap-[18px] p-5', CARD_CLASS)}>
        <Stagger as="ul" appear={enter} className="flex flex-col gap-[18px]">
          {entries.map((entry) => (
            <ArrivingRow key={entry.episode.id} entry={entry} />
          ))}
        </Stagger>
        {counts.length === 0 ? null : (
          <p className="flex flex-wrap gap-x-2 text-[13px] text-muted">
            {counts.map((text, index) => (
              <span key={text}>
                {index === 0 ? null : (
                  <span aria-hidden className="mr-2">
                    ·
                  </span>
                )}
                <span>{text}</span>
              </span>
            ))}
          </p>
        )}
      </div>
    </section>
  )
}
