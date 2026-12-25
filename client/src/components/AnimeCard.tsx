import { ListStatusControl } from '@/components/ListStatusControl'
import { SourceBadge } from '@/components/SourceBadge'
import { PosterCard } from '@/components/ui'
import { keyVisual, summaryLine, type AnimeSummary } from '@/lib/anime'

/**
 * One show in the Browse grid (M15 design handoff "Browse", M22 look).
 *
 * The poster is M22's `PosterCard`: a 2:3 key visual with the title in Sora
 * over a scrim at its foot, lifting under a pointer. Everything else sits
 * *under* the poster, outside the link — the summary line, the "via MAL"
 * caveat and the list-status control — so the link is named by the title
 * alone and the select is its own target: a select nested inside a link is a
 * trap for both mouse and keyboard.
 */
export function AnimeCard({ anime }: { anime: AnimeSummary }) {
  const secondary = summaryLine(anime)

  return (
    <article className="flex min-w-0 flex-col">
      <PosterCard
        to={`/anime/${String(anime.id)}`}
        title={anime.title.preferred}
        image={keyVisual(anime)}
        width="w-full"
      />

      {secondary === '' ? null : (
        <p className="mt-2.5 px-0.5 text-[13px] text-muted">{secondary}</p>
      )}

      <SourceBadge source={anime.source} />

      <ListStatusControl
        animeId={anime.id}
        status={anime.list_status}
        label={`List status for ${anime.title.preferred}`}
        className="mt-2.5"
      />
    </article>
  )
}
