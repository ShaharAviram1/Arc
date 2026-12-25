import { useEffect, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { ErrorState } from '@/components/ErrorState'
import {
  AspectProbe,
  Button,
  buttonClass,
  cx,
  EmptyState,
  Eyebrow,
  FOCUS_RING,
  GLASS_CIRCLE,
  HeroFrame,
  knownAspect,
  MAX_BANNER_ASPECT,
  PosterCard,
  Rail,
  Skeleton,
} from '@/components/ui'
import {
  catalogErrorMessage,
  hasBanner,
  heroArt,
  keyVisual,
  listErrorMessage,
  useMyList,
  useSetListEntry,
  type AnimeSummary,
  type MyListItem,
} from '@/lib/anime'
import { useMe } from '@/lib/auth'
import { useEntrance } from '@/lib/entrance'
import { OutboxProblemRows } from '@/offline/OutboxProblems'
import { outboxRowCount, useOutboxProblems } from '@/offline/useOutbox'
import { useHealth } from '@/lib/health'
import { usePrefersReducedMotion } from '@/lib/media'
import { useRecs, type RecsPage } from '@/lib/recs'
import {
  seasonLabel,
  SEASONS,
  useHome,
  useSchedule,
  type BehindEntry,
  type FailureEntry,
  type Season,
  type SchedulePage,
  type SeasonRef,
} from '@/lib/schedule'
import { appointments, holdings } from '@/pages/home/airing'
import { AiringList } from '@/pages/home/AiringList'
import { ArrivingPanel } from '@/pages/home/ArrivingPanel'
import { ContinueCard, ReadyCard } from '@/pages/home/EpisodeCards'
import { continueWatching, readyToWatch, type EpisodeItem } from '@/pages/home/episodes'
import { NEXT_HERO_LIMIT, NextHero } from '@/pages/home/NextHero'

/**
 * Home (spec §4.6 FR-W1, §5; M22 redesign, notes/design/m22-mock/Main).
 *
 * Since M22 the page opens on **the viewer's next episode**: a banner-height
 * hero for the first of Continue watching (else of Ready to watch), with a
 * strip of the next few that cross-fades the hero when one is picked. The
 * season recommendations that were the hero until M22 (owner, 2026-09-11)
 * move to the Picked for you rail, and take the hero back only when there is
 * nothing to watch — so nothing is lost.
 *
 * Under it, the rails in the order a week runs: what is half-watched (16:9
 * cards with progress), what is ready and unstarted (2:3 posters with a
 * badge), the week's appointments as a list with one availability chip each
 * beside the Arriving now panel (what is on its way to this viewer, with its
 * progress), what has piled up, and what Arc would pick for you. Every block
 * hides itself when it is empty, because a page of empty shelves says
 * "broken", not "quiet week".
 *
 * The data is the `/api/home` aggregate — the shelves, the failures and, since
 * M22, the arriving list and the demand and keep counts, all decided
 * server-side — plus the season grid the Schedule page already asks for, the
 * stored recommendation run the Recs page already holds, and the viewer's list
 * as My List already fetches it: four shared caches, no new call shape and no
 * new endpoint. The page keeps itself current through the episode-state
 * events (§5.9), and asks again every 30 s only while a bar on the Arriving
 * now panel is moving (`useHome`).
 */

const CATCH_UP_LEDE = 'Falling behind is normal. Arc keeps them ready.'

const EMPTY_TITLE = 'Nothing here yet'
const EMPTY_MESSAGE =
  'Nothing here yet. Add a show from Browse, or connect MyAnimeList and Arc will import your ' +
  'list — then this page fills up with what you are watching.'

const HOME_ERROR = 'Could not load your home page.'

/* --- Health ------------------------------------------------------------ */

function HealthBadge() {
  const { data, isPending, isError } = useHealth()

  if (isPending) {
    return <span className="text-[var(--arc-text-muted)]">API: checking…</span>
  }
  if (isError || !data) {
    return <span className="text-[var(--arc-error)]">API: unreachable</span>
  }
  return (
    <>
      <span className="text-[var(--arc-ok)]">API: {data.status}</span>
      <span className="ml-2 text-[var(--arc-text-muted)]">
        {data.version} · {data.env}
      </span>
    </>
  )
}

/* --- Season recommendations (the hero) --------------------------------- */

/** How many shows cycle through the hero at most. */
const HERO_LIMIT = 6

/** How many of the viewer's own genres a season show is matched against. */
const TOP_GENRE_COUNT = 3

/**
 * How many of the six slides the recommendation run may have (owner,
 * 2026-09-11, from production).
 *
 * The run is the same handful of shows until somebody asks for another one, so
 * a hero that is entirely last night's batch stops being a reason to look at
 * the season at all — which is what the owner saw: season rows cached through
 * the MAL fallback carry no genres until a detail fetch reaches them, so the
 * genre rule matched nothing, and the "list has no genres" escape hatch did
 * not fire because the *list* had plenty. Two slides lets the argued picks
 * lead without owning the frame, and the season is now ranked rather than
 * filtered, so it can always fill the rest.
 */
const HERO_PICK_LIMIT = 2

/** How long a hero slide holds. Long enough to read the meta line twice. */
const HERO_INTERVAL_MS = 8000

/** An entry with no score still says something; it says it from the middle. */
const NEUTRAL_SCORE = 5

/**
 * How many banner shows the season has to offer before a banner-less one is
 * turned away entirely (owner, 2026-09-11).
 *
 * The hero is the largest thing on the page and a banner is the only artwork
 * that fills it at its own resolution, so given the choice the carousel takes
 * the shows that have one. `HeroFrame` frames the rest honestly rather than
 * badly — see the poster hero — but a season that has three good frames to
 * offer has no reason to spend a slide on a lesser one. Below three it does:
 * a one-slide carousel of the only banner in the season is a worse page than
 * three real recommendations.
 */
const MIN_BANNER_HEROES = 3

const HERO_EYEBROW = 'Recommended this season'
const ADD_LABEL = 'Add to list'
const ADDED_LABEL = 'On your list'

/** True when a show belongs to exactly the season named. */
function inSeason(anime: AnimeSummary, ref: SeasonRef): boolean {
  return anime.season_year === ref.year && anime.season === ref.season
}

/**
 * The genres the viewer's own list argues for, best first.
 *
 * Weighted by score, since a 9 is a stronger statement than a 6, and an
 * unscored entry counts from the middle of the scale rather than not at all —
 * a list imported from MAL is mostly unscored, and ignoring it would leave the
 * hero with nothing to reason from. Dropped shows are left out: they are
 * evidence against a genre, not for it.
 *
 * Ties break on the genre name so the same list always yields the same three;
 * a hero that reshuffles itself between renders is a bug people cannot report.
 */
function topGenres(list: MyListItem[]): string[] {
  const weights = new Map<string, number>()

  for (const item of list) {
    if (item.entry.status === 'dropped') continue
    const weight = item.entry.score ?? NEUTRAL_SCORE
    for (const genre of item.anime.genres ?? []) {
      weights.set(genre, (weights.get(genre) ?? 0) + weight)
    }
  }

  return [...weights.entries()]
    .sort(([leftGenre, left], [rightGenre, right]) =>
      right === left ? leftGenre.localeCompare(rightGenre) : right - left,
    )
    .slice(0, TOP_GENRE_COUNT)
    .map(([genre]) => genre)
}

/** Every show in the cached season grid, once each, in the server's order. */
function seasonShows(schedule: SchedulePage): AnimeSummary[] {
  const seen = new Set<number>()
  const shows: AnimeSummary[] = []

  for (const day of schedule.days) {
    for (const entry of day.entries) {
      if (seen.has(entry.anime.id)) continue
      seen.add(entry.anime.id)
      shows.push(entry.anime)
    }
  }
  // `ended` is the season's finished shows, on no date of the current week
  // but still shows of the season (owner, 2026-10-04).
  for (const entry of [...schedule.unscheduled, ...schedule.ended]) {
    if (seen.has(entry.anime.id)) continue
    seen.add(entry.anime.id)
    shows.push(entry.anime)
  }
  return shows
}

function genreOverlap(anime: AnimeSummary, genres: string[]): number {
  const own = anime.genres ?? []
  return genres.filter((genre) => own.includes(genre)).length
}

/** The same shows, the ones with a banner first, stable within each group. */
function bannerFirst(candidates: AnimeSummary[]): AnimeSummary[] {
  return [...candidates.filter(hasBanner), ...candidates.filter((anime) => !hasBanner(anime))]
}

/**
 * The same shows, the ones with a banner first, and the rest dropped once
 * there are enough of those to fill a carousel with.
 *
 * Stable within each group, so the argument order above survives: a banner
 * only decides between two shows Arc was equally willing to offer, it never
 * promotes a weaker recommendation over a stronger one.
 */
function preferBanners(candidates: AnimeSummary[]): AnimeSummary[] {
  const banners = candidates.filter(hasBanner)
  if (banners.length >= MIN_BANNER_HEROES) return banners
  return bannerFirst(candidates)
}

/**
 * How many people have the show on a list, or -1 for "the catalogue does not
 * say" — which sorts it below a show with one follower rather than above
 * everything, since an absent number is no evidence of an audience.
 */
function popularityOf(anime: AnimeSummary): number {
  return anime.popularity ?? -1
}

/**
 * The season, best candidate first — ranked, never filtered.
 *
 * Genre overlap with the viewer's own top genres decides it, and a row that
 * carries no genres at all scores zero and sorts last rather than dropping
 * out. That is the fix: every row cached while AniList was down has an empty
 * `genres` until a detail fetch reaches it, and a hero that shows nothing from
 * the season because the catalogue has not been asked yet is worse than one
 * that shows the season in an imperfect order.
 *
 * Below overlap it is popularity, nulls last — the same key the recommendation
 * pool ranks a season by, now that `AnimeSummary` carries it. Which matters
 * most exactly where the genres are missing: a season cached through the MAL
 * fallback ranks on how many people are watching each show rather than on the
 * order the grid happened to be built in. Then a banner (the hero is 21:9, and
 * that is the artwork that fills it), and then the grid's own order, which
 * keeps the set stable between renders.
 */
function rankSeason(shows: AnimeSummary[], genres: string[]): AnimeSummary[] {
  return shows
    .map((anime, order) => ({ anime, order, overlap: genreOverlap(anime, genres) }))
    .sort(
      (left, right) =>
        right.overlap - left.overlap ||
        popularityOf(right.anime) - popularityOf(left.anime) ||
        Number(hasBanner(right.anime)) - Number(hasBanner(left.anime)) ||
        left.order - right.order,
    )
    .map((ranked) => ranked.anime)
}

/**
 * What the hero offers, best argument first.
 *
 * Two sources, and the season is guaranteed a place in the result whenever the
 * grid has an unfollowed show in it. **At most two** slides go to the latest
 * run's picks for something airing now or next — banner-first among those,
 * since they are otherwise equally argued — and the rest of the six come from
 * the season itself, ranked rather than filtered (`rankSeason`). Nothing is
 * turned away for having no genres.
 *
 * Only then is the set cut to six, and only then does artwork get a say: the
 * whole season is weighed on its merits first, so `preferBanners` chooses
 * among everything that qualified rather than among the first six of them.
 * Because the picks are capped at two, it can never drop the season entirely —
 * reaching its three-banner threshold takes at least one banner from the
 * season.
 */
function seasonRecommendations(
  schedule: SchedulePage | undefined,
  recs: RecsPage | undefined,
  list: MyListItem[],
): AnimeSummary[] {
  if (schedule === undefined) return []

  const current: SeasonRef = { year: schedule.year, season: schedule.season }
  const chosen: AnimeSummary[] = []
  const taken = new Set<number>()

  function take(anime: AnimeSummary): void {
    if (taken.has(anime.id)) return
    taken.add(anime.id)
    chosen.push(anime)
  }

  const picks = (recs?.run?.picks ?? [])
    .map((pick) => pick.anime)
    .filter((anime) => inSeason(anime, current) || inSeason(anime, schedule.next))
  for (const anime of bannerFirst(picks).slice(0, HERO_PICK_LIMIT)) take(anime)

  const unfollowed = seasonShows(schedule).filter((anime) => anime.list_status === null)
  for (const anime of rankSeason(unfollowed, topGenres(list))) take(anime)

  return preferBanners(chosen).slice(0, HERO_LIMIT)
}

/**
 * Every show the hero could be showing, by id, whether or not it still
 * qualifies.
 *
 * The hero's line-up is frozen the first time it is non-empty (see `Home`), so
 * adding the show on screen to your list must not make it vanish mid-sentence
 * — but the card still has to read the *current* list status, which is what
 * turns "Add to list" into "On your list". Hence a pool of the unfiltered
 * shows: the order is frozen, the shows themselves are always the fresh ones
 * out of the cache.
 */
function heroPool(
  schedule: SchedulePage | undefined,
  recs: RecsPage | undefined,
): Map<number, AnimeSummary> {
  const pool = new Map<number, AnimeSummary>()

  for (const pick of recs?.run?.picks ?? []) pool.set(pick.anime.id, pick.anime)
  if (schedule !== undefined) {
    for (const anime of seasonShows(schedule)) pool.set(anime.id, anime)
  }
  return pool
}

/** "Fall 2026", or the bare year when the catalogue spells the season oddly. */
function seasonText(anime: AnimeSummary): string | null {
  const { season, season_year } = anime
  if (season_year === null) return null
  if (season !== null && (SEASONS as readonly string[]).includes(season)) {
    return seasonLabel(season_year, season as Season)
  }
  return String(season_year)
}

/**
 * "Madhouse · Fall 2026 · 28 episodes · Adventure, Drama, Fantasy" — the one
 * line under a recommended title. Everything the catalogue does not know is
 * dropped rather than left blank, so a MAL-sourced row gets a short line
 * instead of a row of separators.
 */
function recommendationMeta(anime: AnimeSummary): string {
  const parts: string[] = []

  const { studio, episodes } = anime
  if (studio !== null && studio !== undefined && studio !== '') parts.push(studio)

  const season = seasonText(anime)
  if (season !== null) parts.push(season)

  if (episodes !== null) parts.push(`${String(episodes)} episode${episodes === 1 ? '' : 's'}`)

  const genres = anime.genres ?? []
  if (genres.length > 0) parts.push(genres.slice(0, TOP_GENRE_COUNT).join(', '))

  return parts.join(' · ')
}

/**
 * The shared glass circle (`GLASS_CIRCLE`), in the action row rather than as
 * an overlay on the artwork.
 *
 * They started inside the frame, where the left one landed squarely on top of
 * the eyebrow and the title and the right one floated over the art (owner, in
 * Chrome, 2026-09-11). Nothing in this design sits on artwork except the
 * hero's own title block, so the whole control — ‹ dots › — moved down beside
 * the buttons, which is also where a thumb already is.
 */
const CHEVRON = cx(GLASS_CIRCLE, FOCUS_RING)

/**
 * The one image a slide's frame will actually paint: the wide art when it
 * fills the 21:9 frame, and the poster when the frame is going to wash it
 * instead. Mirrors `HeroFrame`'s own choice, which is why it reads the same
 * two sources of shape — the catalogue's column and the measurement store.
 */
function heroPixels(anime: AnimeSummary): string | null {
  const art = heroArt(anime)
  const aspect = art.aspect ?? knownAspect(art.url)
  if (art.url !== null && aspect !== null && aspect <= MAX_BANNER_ASPECT) return art.url
  return keyVisual(anime) ?? art.url
}

/**
 * Every slide's wide art, measured off-frame as soon as the line-up is known
 * (owner, 2026-09-13).
 *
 * The hero used to measure one banner at a time — the slide on screen — which
 * meant every rotation began at "shape unknown", which is the blurred wash,
 * and swapped to the picture once the probe answered. Six shows, six flashes,
 * every eight seconds. Measuring the whole line-up up front costs six 0×0
 * images once and makes every swap after the first instant, and the answers
 * outlive the page: coming back from a show page, nothing is unknown.
 *
 * Only the art nobody has measured yet is probed, so a backdrop — 16:9 by
 * construction, see `heroArt` — is never fetched twice for the sake of a
 * question that is already answered.
 */
function HeroArtProbes({ items }: { items: AnimeSummary[] }) {
  const urls = items
    .map((anime) => heroArt(anime))
    .filter((art) => art.aspect === null && knownAspect(art.url) === null)
    .map((art) => art.url)
    .filter((url): url is string => url !== null)

  return (
    <>
      {[...new Set(urls)].map((url) => (
        <AspectProbe key={url} url={url} />
      ))}
    </>
  )
}

/**
 * The framed card at the top of Home when there is nothing to watch (M22;
 * until M22 always): shows of the season this viewer might not have found,
 * one at a time. With an episode to watch the next-episode hero takes the
 * frame and these shows are the Picked for you rail.
 *
 * It advances itself every eight seconds and stops the moment a pointer or the
 * keyboard is anywhere inside it — a card that moves out from under the button
 * you were about to press is worse than one that never moved. Under
 * `prefers-reduced-motion` it never starts: the chevrons and dots are then the
 * only way through, which is the whole carousel, just hand-driven.
 */
function SeasonHero({ items }: { items: AnimeSummary[] }) {
  const [index, setIndex] = useState(0)
  const [paused, setPaused] = useState(false)
  // What this hero has put on the list in this session. The caches it reads
  // are refetched after a write, and until that lands the button would say
  // "Add to list" over a show that is already planned.
  const [added, setAdded] = useState<number[]>([])
  const reduced = usePrefersReducedMotion()
  const setEntry = useSetListEntry()

  const count = items.length
  const position = count === 0 ? 0 : Math.min(index, count - 1)
  const anime = items[position]

  useEffect(() => {
    if (count < 2 || paused || reduced) return
    const timer = setTimeout(() => {
      setIndex((current) => (current + 1) % count)
    }, HERO_INTERVAL_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [count, paused, reduced, position])

  // The next slide's pixels, fetched an interval before the frame swaps to
  // them. Knowing a picture's shape is not having it: the swap itself was
  // still a moment of empty frame while the network answered. A probe brings
  // its own copy, so what this really covers is the art no probe touches —
  // the backdrops, which is most of a season. One slide ahead and no further:
  // warming all six on load is the season's whole artwork for the sake of a
  // carousel the viewer may not sit through.
  const upcoming = count < 2 ? undefined : items[(position + 1) % count]
  const warm = upcoming === undefined ? null : heroPixels(upcoming)
  useEffect(() => {
    if (warm === null) return
    const image = new Image()
    image.src = warm
  }, [warm])

  if (anime === undefined) return null

  const animeId = anime.id
  const onList = anime.list_status !== null || added.includes(animeId)
  const meta = recommendationMeta(anime)
  const { native } = anime.title
  const wide = heroArt(anime)

  function step(delta: number): void {
    setIndex((((position + delta) % count) + count) % count)
  }

  function add(): void {
    setEntry.mutate(
      { animeId, status: 'planned' },
      {
        onSuccess: () => {
          setAdded((current) => (current.includes(animeId) ? current : [...current, animeId]))
        },
      },
    )
  }

  return (
    <section
      aria-label={HERO_EYEBROW}
      onMouseEnter={() => {
        setPaused(true)
      }}
      onMouseLeave={() => {
        setPaused(false)
      }}
      onFocus={() => {
        setPaused(true)
      }}
      onBlur={() => {
        setPaused(false)
      }}
    >
      {/* The shape travels with the url: a backdrop fills the frame on the
          first render rather than after a measurement. */}
      <HeroFrame banner={wide.url} bannerAspect={wide.aspect} poster={keyVisual(anime)}>
        <Eyebrow>{HERO_EYEBROW}</Eyebrow>
        <h1 className="mt-2.5 font-display text-[clamp(30px,5vw,56px)] leading-[1.04] font-bold tracking-[-0.02em] text-pretty text-text">
          {anime.title.preferred}
        </h1>
        {native === null || native === '' ? null : (
          <p className="mt-2 font-jp text-[17px] tracking-[0.02em] text-[rgba(235,239,245,0.78)]">
            {native}
          </p>
        )}
        {meta === '' ? null : (
          <p className="mt-3.5 text-[16px] leading-[1.5] text-[rgba(235,239,245,0.85)]">{meta}</p>
        )}
      </HeroFrame>

      <div className="mt-[22px] flex flex-wrap items-center gap-3.5">
        <Button variant="primary" disabled={onList || setEntry.isPending} onClick={add}>
          {onList ? ADDED_LABEL : ADD_LABEL}
        </Button>
        <Link to={`/anime/${String(animeId)}`} className={buttonClass('secondary')}>
          Details
        </Link>

        {count > 1 ? (
          <div className="ml-auto flex items-center gap-1.5">
            <button
              type="button"
              aria-label="Previous recommendation"
              onClick={() => {
                step(-1)
              }}
              className={CHEVRON}
            >
              <span aria-hidden>‹</span>
            </button>

            <div className="flex items-center">
              {items.map((item, slide) => (
                <button
                  key={item.id}
                  type="button"
                  aria-label={item.title.preferred}
                  aria-current={slide === position ? 'true' : undefined}
                  onClick={() => {
                    setIndex(slide)
                  }}
                  className={cx(
                    'flex h-11 w-6 items-center justify-center rounded-nav',
                    FOCUS_RING,
                  )}
                >
                  <span
                    aria-hidden
                    className={cx(
                      'h-2 w-2 rounded-full transition-colors duration-200',
                      slide === position
                        ? 'bg-[var(--arc-text)]'
                        : 'bg-[rgba(255,255,255,0.3)] hover:bg-[rgba(255,255,255,0.55)]',
                    )}
                  />
                </button>
              ))}
            </div>

            <button
              type="button"
              aria-label="Next recommendation"
              onClick={() => {
                step(1)
              }}
              className={CHEVRON}
            >
              <span aria-hidden>›</span>
            </button>
          </div>
        ) : null}
      </div>

      {setEntry.error === null ? null : (
        <p role="alert" className="mt-2.5 text-[13px] text-[var(--arc-error)]">
          {listErrorMessage(setEntry.error)}
        </p>
      )}

      <HeroArtProbes items={items} />
    </section>
  )
}

/* --- Catch up ----------------------------------------------------------- */

/**
 * "Fall 2023 · 4 episodes behind" — the count is prose and muted on purpose
 * (the design calls it out): being a cour behind is normal, and a red badge on
 * the artwork would turn a shelf of good shows into a list of chores.
 */
function behindMeta(item: BehindEntry): string {
  const parts: string[] = []
  const { season, season_year, format } = item.anime
  // A season the catalogue spells in a way this client does not know is left
  // out rather than printed raw: "FALL 2023" in a shelf of prose reads as a bug.
  if (season !== null && season_year !== null && (SEASONS as readonly string[]).includes(season)) {
    parts.push(seasonLabel(season_year, season as Season))
  } else if (format !== null) {
    parts.push(format)
  }
  parts.push(`${String(item.behind)} episode${item.behind === 1 ? '' : 's'} behind`)
  return parts.join(' · ')
}

/* --- The viewer's own failures ----------------------------------------- */

/**
 * The failure banner (spec FR-W6, M16, owner 2026-09-12: "a user's own failed
 * downloads, transcodes and MAL writes").
 *
 * Above the hero, because a thing that is broken is the one piece of news on
 * this page that does not wait for a scroll. Quiet, though: one
 * row per failure, no icon, no colour on the strip itself, the reason in the
 * muted voice the rest of the page uses. Arc saying "this stopped" should read
 * like Arc saying "this is ready", not like an alarm; an episode nobody can
 * play is a fact, and shouting it does not fix it.
 *
 * Three rows and then a fold: the banner has to be dismissable one row at a
 * time (a transcode an admin is already looking at is not news twice), and a
 * list of eleven above the hero would be the page.
 *
 * Every row links to where the thing can be *done*: an episode's show page,
 * where FR-A7's per-episode state and the admin retry live, and the sync log
 * for a MyAnimeList write, where FR-M5's revert does. The banner itself offers
 * no action beyond putting a row away.
 */

/** How many rows are shown before the "+N more" fold. */
const FAILURES_SHOWN = 3

const FAILURE_REGION = 'Problems on your shows'

/**
 * Dismissal is per failure, per account, in this browser — no round trip
 * (small call, M16; the server is told nothing, because there is nothing for
 * anybody else to know about one person putting one row away).
 *
 * One `localStorage` entry per dismissed failure, keyed by the viewer's id and
 * the server's own failure key. A key per row rather than a list
 * under one key because the rows arrive and leave independently, and because
 * it makes the pruning below a plain prefix scan.
 *
 * Nothing here trusts the store: every read and write is wrapped, since the
 * accessor itself throws in a browser set to block site data, and a page that
 * will not render because it could not remember a dismissal would be a poor
 * trade.
 */
const FAILURE_KEY_PREFIX = 'arc:failure-dismissed:'

function failureStoreKey(userId: number, key: string): string {
  return `${FAILURE_KEY_PREFIX}${String(userId)}:${key}`
}

/**
 * The keys this account has dismissed that the server still reports — and, on
 * the way, the ones it no longer reports are deleted.
 *
 * The pruning is what keeps the store bounded: a failure key carries the
 * moment the failure happened (FR-A6 retries daily, so a stubborn episode
 * mints a new key a day), and without this every one of them would sit in the
 * browser for ever. Called once per mount, which is often enough — the store
 * only grows when the page is opened.
 */
function pruneDismissed(userId: number, live: readonly string[]): Set<string> {
  const wanted = new Set(live.map((key) => failureStoreKey(userId, key)))
  const kept = new Set<string>()
  try {
    const mine = `${FAILURE_KEY_PREFIX}${String(userId)}:`
    const stored: string[] = []
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index)
      if (key !== null && key.startsWith(mine)) stored.push(key)
    }
    for (const key of stored) {
      if (wanted.has(key)) {
        kept.add(key.slice(mine.length))
      } else {
        window.localStorage.removeItem(key)
      }
    }
  } catch {
    // Nothing remembered, so nothing is hidden: every failure is shown, which
    // is the right way round for this feature to fail.
    return new Set<string>()
  }
  return kept
}

function rememberDismissed(userId: number, key: string): void {
  try {
    window.localStorage.setItem(failureStoreKey(userId, key), '1')
  } catch {
    // The row still goes away for this visit; it comes back on the next one.
  }
}

/** "Download failed" / "Preparing failed" / "MyAnimeList update failed". */
function failureLabel(failure: FailureEntry): string {
  if (failure.kind === 'mal') return 'MyAnimeList update failed'
  // FR-P4's `failed` is a transcode that broke; FR-A6's `unavailable` is Arc
  // not finding the file in the first place. Two different people fix them.
  return failure.state === 'failed' ? 'Preparing failed' : 'Download failed'
}

/** A JSONB value from the write log, where it is a thing worth printing. */
function valueText(value: unknown): string | null {
  if (typeof value === 'string' && value !== '') return value
  if (typeof value === 'number') return String(value)
  return null
}

/**
 * What the row names: the show, and then the episode or the field.
 *
 * "Frieren: Beyond Journey's End · Episode 14" for an episode;
 * "Frieren: Beyond Journey's End · progress 12 → 13" for a write, because
 * which field and which value is the whole content of a MyAnimeList failure.
 */
function failureSubject(failure: FailureEntry): string {
  const title = failure.anime.title.preferred
  if (failure.kind === 'mal') {
    if (failure.field === null) return title
    const from = valueText(failure.old_value)
    const to = valueText(failure.new_value)
    const change = to === null ? failure.field : `${failure.field} ${from ?? '—'} → ${to}`
    return `${title} · ${change}`
  }
  if (failure.episode_number === null) return title
  return `${title} · Episode ${String(failure.episode_number)}`
}

function FailureRow({ failure, onDismiss }: { failure: FailureEntry; onDismiss: () => void }) {
  const subject = failureSubject(failure)
  const label = failureLabel(failure)
  const to = failure.kind === 'mal' ? '/mal' : `/anime/${String(failure.anime.id)}`
  const linkText = failure.kind === 'mal' ? 'Sync log' : 'Show page'

  return (
    <li className="flex items-baseline gap-2.5 border-t-[0.5px] border-[var(--arc-border)] px-3.5 py-2.5 text-[14px] first:border-t-0">
      <span className="shrink-0 font-semibold text-[var(--arc-text)]">{label}</span>
      <span className="min-w-0 flex-1 text-[var(--arc-text-muted)]">
        <span className="text-[var(--arc-text)]">{subject}</span>
        {' — '}
        {failure.reason}
      </span>
      <Link
        to={to}
        className={cx(
          'shrink-0 rounded-nav text-[13px] font-semibold text-[var(--arc-text)] underline decoration-[var(--arc-border-strong)] decoration-1 underline-offset-4 hover:decoration-[var(--arc-text)]',
          FOCUS_RING,
        )}
      >
        {linkText}
      </Link>
      <button
        type="button"
        aria-label={`Dismiss ${label}: ${subject}`}
        onClick={onDismiss}
        className={cx(
          'shrink-0 rounded-full px-2 py-1 text-[14px] leading-none text-[var(--arc-text-muted)] hover:text-[var(--arc-text)]',
          FOCUS_RING,
        )}
      >
        <span aria-hidden>✕</span>
      </button>
    </li>
  )
}

function FailureBanner({ userId, failures }: { userId: number; failures: FailureEntry[] }) {
  // Pruned once, at mount, against the list this render was given: a key the
  // server has stopped reporting is a failure that is over, and remembering
  // that somebody dismissed it is remembering nothing.
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() =>
    pruneDismissed(
      userId,
      failures.map((failure) => failure.key),
    ),
  )
  const [expanded, setExpanded] = useState(false)
  // Offline progress the server would not take, or that is waiting for
  // another account (FR-S8): kept on the device, so shown here until dismissed.
  const offline = useOutboxProblems()

  const rows = failures.filter((failure) => !dismissed.has(failure.key))
  if (rows.length === 0 && outboxRowCount(offline) === 0) return null

  const shown = expanded ? rows : rows.slice(0, FAILURES_SHOWN)
  const folded = rows.length - shown.length

  return (
    <section
      aria-label={FAILURE_REGION}
      className="mb-5 rounded-nav border-[0.5px] border-[var(--arc-border)] bg-[var(--arc-surface)]"
    >
      <ul>
        {shown.map((failure) => (
          <FailureRow
            key={failure.key}
            failure={failure}
            onDismiss={() => {
              rememberDismissed(userId, failure.key)
              setDismissed((current) => new Set(current).add(failure.key))
            }}
          />
        ))}
        <OutboxProblemRows problems={offline} />
      </ul>
      {folded > 0 ? (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className={cx(
            'w-full rounded-b-nav border-t-[0.5px] border-[var(--arc-border)] px-3.5 py-2 text-left text-[13px] text-[var(--arc-text-muted)] hover:text-[var(--arc-text)]',
            FOCUS_RING,
          )}
        >
          +{String(folded)} more
        </button>
      ) : null}
    </section>
  )
}

/* --- Picked for you ---------------------------------------------------- */

const PICKS_LEDE = 'From your latest recommendation run.'
const SEASON_PICKS_LEDE =
  'Shows of this season Arc thinks you would like, and your latest recommendation run.'

/** "Fall 2026 · TV", with whatever the catalogue knows. */
function pickMeta(anime: AnimeSummary): string {
  return [seasonText(anime), anime.format]
    .filter((part) => part !== null && part !== '')
    .join(' · ')
}

/**
 * Picked for you (M22): the season recommendations that were the hero until
 * M22, then the rest of the latest run's picks — every show the old hero and
 * the old picks shelf offered, once each. When the season recommendations
 * are the hero (nothing to watch), the rail carries only what the hero does
 * not.
 */
function pickedForYou(
  season: AnimeSummary[],
  picks: AnimeSummary[],
  seasonIsHero: boolean,
): { shows: AnimeSummary[]; fromSeason: boolean } {
  const shows: AnimeSummary[] = []
  const taken = new Set<number>()
  const take = (anime: AnimeSummary) => {
    if (taken.has(anime.id)) return
    taken.add(anime.id)
    shows.push(anime)
  }
  if (seasonIsHero) {
    for (const anime of season) taken.add(anime.id)
  } else {
    for (const anime of season) take(anime)
  }
  for (const anime of picks) take(anime)
  return { shows, fromSeason: !seasonIsHero && season.length > 0 }
}

/* --- Page -------------------------------------------------------------- */

/** The spacing between the page's blocks: the mock's 48px rhythm. */
const RHYTHM = 'gap-12'

/** The page's shape while `/api/home` is on its way: a hero, two rails, the list and the panel. */
function HomeSkeleton() {
  return (
    <div role="status">
      <span className="sr-only">Loading…</span>
      <div aria-hidden className={cx('flex flex-col', RHYTHM)}>
        <div className="skeleton-sweep h-[468px] w-full rounded-hero sm:h-[520px] lg:h-[560px]" />
        <div>
          <div className="skeleton-sweep h-6 w-48 rounded-thumb" />
          <Skeleton shape="tile" count={4} label={null} className="mt-4" />
        </div>
        <div>
          <div className="skeleton-sweep h-6 w-40 rounded-thumb" />
          <Skeleton shape="key" count={6} label={null} className="mt-4" />
        </div>
        <div className="flex flex-wrap gap-6">
          <div className="min-w-0 flex-[999_1_560px]">
            <div className="skeleton-sweep h-6 w-44 rounded-thumb" />
            <Skeleton shape="row" count={4} label={null} className="mt-4" />
          </div>
          <div className="min-w-0 flex-[1_1_320px]">
            <div className="skeleton-sweep h-6 w-36 rounded-thumb" />
            <div className="skeleton-sweep mt-4 h-[220px] rounded-[20px]" />
          </div>
        </div>
      </div>
    </div>
  )
}

export function Home() {
  const { data: me } = useMe()
  const home = useHome()
  const schedule = useSchedule()
  const recs = useRecs()
  const myList = useMyList()

  // The season recommendations' line-up is worked out once, from the first
  // render at which all three of its inputs have answered — a set that is
  // rebuilt on every render would drop the show under the cursor the moment
  // it was added to the list, and a set built while `/api/list` was still in
  // flight would be the no-genres fallback rather than this viewer's own.
  const heroReady = !schedule.isPending && !recs.isPending && !myList.isPending
  const candidates = heroReady
    ? seasonRecommendations(schedule.data, recs.data, myList.data ?? [])
    : []
  const [heroOrder, setHeroOrder] = useState<number[] | null>(null)
  if (heroOrder === null && candidates.length > 0) {
    setHeroOrder(candidates.map((anime) => anime.id))
  }
  const pool = heroPool(schedule.data, recs.data)
  const seasonItems = (heroOrder ?? [])
    .map((id) => pool.get(id))
    .filter((anime): anime is AnimeSummary => anime !== undefined)

  const data = home.data
  const timezone = me?.timezone ?? ''

  // A page drawn from a cached answer is there at once on its first paint;
  // anything that arrives after it rises in (spec §5 "Motion"). The schedule
  // and the recommendations answer on their own clocks, so each block that
  // reads them has its own.
  const enter = useEntrance(data !== undefined)
  const weekEnter = useEntrance(schedule.data !== undefined)
  const picksEnter = useEntrance(heroReady)

  if (home.isError) {
    return (
      <section>
        <h1 className="sr-only">Watch Now</h1>
        <ErrorState
          message={catalogErrorMessage(home.error, HOME_ERROR)}
          pending={home.isFetching}
          onRetry={() => {
            void home.refetch()
          }}
        />
        <Footer />
      </section>
    )
  }

  if (data === undefined) {
    return (
      <section>
        <h1 className="sr-only">Watch Now</h1>
        <HomeSkeleton />
        <Footer />
      </section>
    )
  }

  const started = continueWatching(data)
  const ready = readyToWatch(data)
  const fresh = new Set(data.new_this_week.map((entry) => entry.episode.id))
  const held = holdings(data)
  const week = schedule.data === undefined ? [] : appointments(schedule.data, timezone)
  const arriving = data.arriving ?? []

  // The hero is the viewer's next episode — the first of Continue watching,
  // else of Ready to watch — with the next few in its strip. With nothing to
  // watch, the season recommendations take it (FR-W1 as amended in M22).
  const nextItems: EpisodeItem[] = []
  for (const item of [...started, ...ready]) {
    if (nextItems.some((taken) => taken.episode.id === item.episode.id)) continue
    nextItems.push(item)
    if (nextItems.length === NEXT_HERO_LIMIT) break
  }
  const seasonIsHero = nextItems.length === 0 && seasonItems.length > 0
  const hasHero = nextItems.length > 0 || seasonIsHero

  const picks = heroReady
    ? pickedForYou(
        seasonItems,
        (recs.data?.run?.picks ?? []).map((pick) => pick.anime),
        seasonIsHero,
      )
    : { shows: [], fromSeason: false }

  // Built as a list rather than conditionals in the tree, so the 48px rhythm
  // is one gap between whatever survived rather than a margin each block has
  // to work out for itself. Every block hides itself when it is empty: a page
  // of empty shelves says "broken", not "quiet week".
  const blocks: ReactNode[] = []

  if (started.length > 0) {
    blocks.push(
      <Rail key="continue" title="Continue watching" stagger appear={enter}>
        {started.map((item) => (
          <ContinueCard key={item.episode.id} item={item} grow={enter} />
        ))}
      </Rail>,
    )
  }

  if (ready.length > 0) {
    blocks.push(
      <Rail key="ready" title="Ready to watch" stagger appear={enter}>
        {ready.map((item) => (
          <ReadyCard key={item.episode.id} item={item} fresh={fresh.has(item.episode.id)} />
        ))}
      </Rail>,
    )
  }

  if (week.length > 0 || arriving.length > 0) {
    blocks.push(
      <div key="week" className="flex flex-wrap items-start gap-6">
        {week.length > 0 ? (
          <div className="min-w-0 flex-[999_1_560px]">
            <AiringList
              rows={week}
              held={held}
              enter={weekEnter}
              action={
                <Link to="/schedule" className={buttonClass('chip')}>
                  Full schedule
                </Link>
              }
            />
          </div>
        ) : null}
        {arriving.length > 0 ? (
          <div className="min-w-0 flex-[1_1_320px]">
            <ArrivingPanel entries={arriving} demand={data.demand} keep={data.keep} enter={enter} />
          </div>
        ) : null}
      </div>,
    )
  }

  if (data.behind.length > 0) {
    blocks.push(
      <Rail key="catch-up" title="Catch up" lede={CATCH_UP_LEDE} stagger appear={enter}>
        {data.behind.map((item) => (
          <PosterCard
            key={item.anime.id}
            to={`/anime/${String(item.anime.id)}`}
            title={item.anime.title.preferred}
            image={keyVisual(item.anime)}
            sub={behindMeta(item)}
          />
        ))}
      </Rail>,
    )
  }

  if (picks.shows.length > 0) {
    blocks.push(
      <Rail
        key="picks"
        title="Picked for you"
        lede={picks.fromSeason ? SEASON_PICKS_LEDE : PICKS_LEDE}
        stagger
        appear={picksEnter}
        action={
          <Link to="/recs" className={buttonClass('chip')}>
            Recommendations
          </Link>
        }
      >
        {picks.shows.map((anime) => (
          <PosterCard
            key={anime.id}
            to={`/anime/${String(anime.id)}`}
            title={anime.title.preferred}
            image={keyVisual(anime)}
            sub={pickMeta(anime)}
          />
        ))}
      </Rail>,
    )
  }

  // The viewer's own failures (FR-W6). Keyed on the account so that signing in
  // as somebody else starts from their own dismissals rather than inheriting a
  // set built for the previous viewer.
  const failures = data.failures ?? []

  return (
    <section>
      {/*
        Mounted even with nothing to show: the banner is what prunes the
        dismissal store, and a store only pruned while something is broken
        would keep every key from a good week for ever (orchestrator,
        2026-09-18). It renders nothing itself when there are no rows.
      */}
      {me != null ? <FailureBanner key={me.id} userId={me.id} failures={failures} /> : null}

      {nextItems.length > 0 ? (
        <NextHero items={nextItems} arriving={held.arriving} enter={enter} />
      ) : seasonIsHero ? (
        <SeasonHero items={seasonItems} />
      ) : (
        // With no hero the page has to start with something, and a frame's
        // worth of blank space is not it.
        <h1 className="font-display text-[clamp(26px,4.5vw,34px)] leading-tight font-bold tracking-[-0.02em] text-text">
          Watch Now
        </h1>
      )}

      {blocks.length === 0 && !hasHero ? (
        <EmptyState
          className="mt-7"
          title={EMPTY_TITLE}
          message={EMPTY_MESSAGE}
          action={
            <Link to="/search" className={buttonClass('primary')}>
              Browse the catalogue
            </Link>
          }
        />
      ) : null}

      {blocks.length === 0 ? null : (
        <div className={cx('flex flex-col', RHYTHM, hasHero ? 'mt-10 sm:mt-12' : 'mt-8')}>
          {blocks}
        </div>
      )}

      <Footer />
    </section>
  )
}

/**
 * TMDB's required attribution, verbatim from their terms of use.
 *
 * Text only: the logo is offered, not demanded, and a wordmark in the quietest
 * line on the page would be louder than the credit deserves.
 */
const TMDB_ATTRIBUTION = 'This product uses the TMDB API but is not endorsed or certified by TMDB.'

/** The API's own state, kept from the pre-M15 page: quiet, and last. */
function Footer() {
  const { data } = useHealth()

  return (
    <footer className="mt-[72px] text-[13px] text-[var(--arc-text-muted)]">
      <p>
        <HealthBadge />
      </p>
      {data?.tmdb_enabled ? <p className="mt-1">{TMDB_ATTRIBUTION}</p> : null}
    </footer>
  )
}
