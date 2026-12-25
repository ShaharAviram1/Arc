import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { AnimeCard } from '@/components/AnimeCard'
import { ErrorState } from '@/components/ErrorState'
import { Button, buttonClass, Chip, cx, EmptyState, Stagger } from '@/components/ui'
import { catalogErrorMessage, isSearchable, useAnimeSearch, type AnimeSummary } from '@/lib/anime'
import { useEntrance } from '@/lib/entrance'
import { seasonLabel, useSchedule, type SchedulePage } from '@/lib/schedule'

/**
 * Browse (spec §4.1 FR-C1, §5; design handoff "Browse").
 *
 * The search field lives in the toolbar now, so this page reads `?q=` and
 * renders what it finds there — the URL is still the only source of truth for
 * what is being searched, which is what kept a search shareable and
 * survivable across a refresh. Nothing else about the query changed.
 *
 * With no query there is nothing to search for, and the catalogue has no
 * "everything, newest first" endpoint to offer instead, so the page shows the
 * current season — the same `/api/schedule` answer the Schedule page holds,
 * usually already in cache — and says so rather than claiming to be the whole
 * catalogue.
 */

const IDLE_HINT = 'Search the catalogue by title'

const SEASON_UNAVAILABLE = 'Could not load this season. Search by title instead.'

/** The chip that means "no filter", and the label it wears. */
const ALL = 'All'

/**
 * Every genre present in the results, alphabetically.
 *
 * Built from what came back rather than from a fixed list: a chip that
 * filters the grid to nothing is a dead control, and the catalogue's genre
 * vocabulary is AniList's, not something this client should hardcode.
 */
function genresIn(results: readonly AnimeSummary[]): string[] {
  const seen = new Set<string>()
  for (const anime of results) {
    for (const genre of anime.genres ?? []) {
      if (genre !== '') seen.add(genre)
    }
  }
  return [...seen].sort((a, b) => a.localeCompare(b))
}

/**
 * The season grid flattened into a list of shows, days first and then the
 * films and OVAs with no slot. A show that airs twice a week is one card.
 */
function seasonResults(schedule: SchedulePage): AnimeSummary[] {
  const results: AnimeSummary[] = []
  const seen = new Set<number>()
  // `ended` too: the season's finished shows are on no date of the current
  // week, and still shows of the season (owner, 2026-10-04).
  for (const entry of [
    ...schedule.days.flatMap((day) => day.entries),
    ...schedule.unscheduled,
    ...schedule.ended,
  ]) {
    if (seen.has(entry.anime.id)) continue
    seen.add(entry.anime.id)
    results.push(entry.anime)
  }
  return results
}

/** The grid's columns: posters at least 172px wide, as many as fit. */
const GRID =
  'grid gap-x-5 gap-y-8 [grid-template-columns:repeat(auto-fill,minmax(150px,1fr))] sm:[grid-template-columns:repeat(auto-fill,minmax(172px,1fr))]'

/** How many placeholder posters the grid shows while it waits. */
const SKELETON_CARDS = 12

/**
 * Loading, in the grid's own shape: posters, a title line and the status
 * control's pill, so nothing moves when the cards land. (`Skeleton`'s `key`
 * shape is a rail, not a grid, hence the blocks drawn here with the same
 * `skeleton-sweep` utility.)
 */
function GridSkeleton() {
  return (
    <div role="status" className="mt-8">
      <span className="sr-only">Loading…</span>
      <div aria-hidden className={GRID}>
        {Array.from({ length: SKELETON_CARDS }, (_, i) => (
          <div key={i}>
            <div className="skeleton-sweep aspect-[2/3] w-full rounded-card" />
            <div className="skeleton-sweep mt-2.5 h-3 w-1/2 rounded-thumb" />
            <div className="skeleton-sweep mt-2.5 h-11 w-full rounded-full" />
          </div>
        ))}
      </div>
    </div>
  )
}

function Grid({
  results,
  dim,
  appear,
}: {
  results: readonly AnimeSummary[]
  dim: boolean
  appear: boolean
}) {
  return (
    <Stagger
      appear={appear}
      className={cx('mt-8 transition-opacity duration-200', GRID, dim && 'opacity-60')}
      itemClassName="min-w-0"
    >
      {results.map((anime) => (
        <AnimeCard key={anime.id} anime={anime} />
      ))}
    </Stagger>
  )
}

export function Search() {
  const [searchParams] = useSearchParams()
  const query = searchParams.get('q') ?? ''
  const searching = isSearchable(query)

  // Paging belongs to the query, so a new search starts at page one. Adjusted
  // during render rather than in an effect: an effect would let page 3 of the
  // previous search fire one request against the new one first.
  const [page, setPage] = useState(1)
  const [seenQuery, setSeenQuery] = useState(query)
  if (query !== seenQuery) {
    setSeenQuery(query)
    setPage(1)
  }

  const [genre, setGenre] = useState(ALL)

  const search = useAnimeSearch(query, page)
  const schedule = useSchedule()

  const season = schedule.data
  const results = searching
    ? (search.data?.results ?? [])
    : season === undefined
      ? []
      : seasonResults(season)

  const genres = genresIn(results)
  // A filter whose chip is no longer on screen must not keep filtering.
  const active = genre !== ALL && genres.includes(genre) ? genre : ALL
  const shown =
    active === ALL ? results : results.filter((anime) => (anime.genres ?? []).includes(active))

  const lede = searching
    ? `${String(results.length)} result${results.length === 1 ? '' : 's'} for “${query.trim()}”`
    : season === undefined
      ? 'The current season in Arc’s catalogue. Search by title to look further.'
      : `${seasonLabel(season.year, season.season)} in Arc’s catalogue. Search by title to look further.`

  const pending = searching ? search.isPending : schedule.isPending
  const failed = searching ? search.isError : schedule.isError
  // A grid drawn from a cached answer (the season, usually) is there at once
  // on the first paint; one that arrives later, or a new page of results,
  // enters in a wave. A refetch never replays it.
  const appear = useEntrance(!pending)

  return (
    <section>
      <h1 className="font-display text-[clamp(30px,5vw,40px)] leading-[1.06] font-bold tracking-[-0.02em] text-text">
        Browse
      </h1>
      <p className="mt-3 max-w-[66ch] text-[15px] leading-[1.6] text-soft">{lede}</p>

      <div className="mt-7 flex flex-wrap items-center gap-2.5">
        {genres.length === 0 ? null : (
          <div role="group" aria-label="Filter by genre" className="flex flex-wrap gap-2.5">
            <Chip
              active={active === ALL}
              onClick={() => {
                setGenre(ALL)
              }}
            >
              {ALL}
            </Chip>
            {genres.map((value) => (
              <Chip
                key={value}
                active={active === value}
                onClick={() => {
                  setGenre(value)
                }}
              >
                {value}
              </Chip>
            ))}
          </div>
        )}
        <Link to="/recs" className={buttonClass('secondary', 'ml-auto', { size: 'md' })}>
          Recommendations
        </Link>
      </div>

      {failed ? (
        <ErrorState
          className="mt-8"
          message={
            searching
              ? catalogErrorMessage(search.error, 'Search failed. Try again.')
              : catalogErrorMessage(schedule.error, SEASON_UNAVAILABLE)
          }
          pending={searching ? search.isFetching : schedule.isFetching}
          onRetry={() => {
            void (searching ? search.refetch() : schedule.refetch())
          }}
        />
      ) : pending ? (
        <GridSkeleton />
      ) : shown.length === 0 ? (
        <EmptyState
          className="mt-8"
          message={
            searching
              ? page === 1
                ? `No results for “${query.trim()}”`
                : 'No more results'
              : IDLE_HINT
          }
        />
      ) : (
        <Grid
          results={shown}
          dim={searching && (search.isPlaceholderData || search.isFetching)}
          appear={appear}
        />
      )}

      {searching && search.data !== undefined && (search.data.has_next || page > 1) ? (
        <div className="mt-10 flex items-center justify-center gap-3">
          <Button
            variant="secondary"
            size="md"
            disabled={page === 1 || search.isFetching}
            onClick={() => {
              setPage((current) => Math.max(1, current - 1))
            }}
          >
            Previous
          </Button>
          <span className="min-w-[4.5rem] text-center text-[14px] text-muted tabular-nums">
            Page {page}
          </span>
          <Button
            variant="secondary"
            size="md"
            disabled={!search.data.has_next || search.isFetching}
            onClick={() => {
              setPage((current) => current + 1)
            }}
          >
            More
          </Button>
        </div>
      ) : null}
    </section>
  )
}
