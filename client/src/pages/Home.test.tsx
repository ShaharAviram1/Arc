import { QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MotionProvider } from '@/components/ui'
import { createQueryClient } from '@/lib/queryClient'
import type { AnimeSummary, EpisodeOut, MyListItem } from '@/lib/anime'
import type { RecsPage } from '@/lib/recs'
import {
  todayInTimezone,
  weekdayInTimezone,
  WEEKDAY_CODES,
  WEEKDAY_LABELS,
  type ArrivingEntry,
  type FailureEntry,
  type HomePage,
  type ScheduleDay,
  type ScheduleEntry,
  type SchedulePage,
} from '@/lib/schedule'
import { Home } from '@/pages/Home'
import {
  APOTHECARY,
  CONTINUE_FRIEREN,
  EMPTY_HOME,
  EMPTY_SCHEDULE,
  FRIEREN,
  HOME_PAGE,
  HOME_PAGE_CONTINUE,
  HOME_PAGE_CONTINUE_NO_DURATION,
  listEntry,
  RECS_PAGE,
  RECS_PAGE_EMPTY,
  scheduleEntry,
} from '@/test/animeFixtures'
import {
  callTo,
  jsonBodyOf,
  mockApi,
  requestsMade,
  TEST_USER,
  type MockRoutes,
} from '@/test/apiMock'
import { flushMotion } from '@/test/motionFrames'

const HEALTH = { status: 'ok', version: '0.1.0', env: 'dev', tmdb_enabled: false }

/** Every shelf on the page asks for something; a test opts into the answers. */
function renderHome(routes: MockRoutes) {
  const fetchMock = mockApi({
    'GET /api/auth/me': { body: TEST_USER },
    'GET /api/health': { body: HEALTH },
    'GET /api/schedule': { body: EMPTY_SCHEDULE },
    'GET /api/recs': { body: RECS_PAGE_EMPTY },
    'GET /api/list': { body: [] },
    ...routes,
  })
  const router = createMemoryRouter(
    [
      { path: '/', element: <Home /> },
      { path: '/anime/:id', element: <p>show page</p> },
      { path: '/watch/:episodeId', element: <p>player</p> },
      { path: '/schedule', element: <p>schedule page</p> },
      { path: '/search', element: <p>browse page</p> },
      { path: '/recs', element: <p>recs page</p> },
    ],
    { initialEntries: ['/'] },
  )
  render(
    <QueryClientProvider client={createQueryClient()}>
      <MotionProvider>
        <RouterProvider router={router} />
      </MotionProvider>
    </QueryClientProvider>,
  )
  return fetchMock
}

/** A shelf, by its heading: `Shelf` renders one `<section>` per heading. */
function shelf(name: string): HTMLElement {
  const heading = screen.getByRole('heading', { level: 2, name })
  return heading.closest('section') as HTMLElement
}

/**
 * The progress on a card, as its bar reports it (M22: a `ProgressBar` drawn
 * with `scaleX`, so the percentage is the bar's own `aria-valuenow`, rounded,
 * rather than an inline width).
 */
function progressOf(tile: HTMLElement): string | undefined {
  return tile.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow') ?? undefined
}

/** The card's 16:9 frame, wherever the card's own wrapper puts it. */
function stillFrame(tile: HTMLElement): Element | null {
  return tile.querySelector('.aspect-\\[16\\/9\\]')
}

/** Which column is "today" for the test user, so a fixture can land on it. */
const TODAY = weekdayInTimezone(TEST_USER.timezone)

/**
 * One followed show airing tonight, one airing on another day.
 *
 * Tonight's slot is an *upcoming* broadcast by default (`next_at` in 2099), so
 * the server would send `watched: null` for it — which is what `tonight` lets a
 * test override when it wants the aired-and-watched case instead.
 */
/**
 * The current season's dated days as the server sends them: Monday of the
 * viewer's week through six days past today, in the test user's zone, read
 * off whatever the clock says (owner, 2026-10-04).
 */
function datedDays(at: Date = new Date()): ScheduleDay[] {
  const today = todayInTimezone(TEST_USER.timezone, at) ?? '2026-10-06'
  const [year, month, day] = today.split('-').map(Number) as [number, number, number]
  const noon = Date.UTC(year, month - 1, day, 12)
  const weekday = (new Date(noon).getUTCDay() + 6) % 7
  return Array.from({ length: weekday + 7 }, (_, index) => {
    const date = new Date(noon + (index - weekday) * 86_400_000)
    return {
      weekday: (date.getUTCDay() + 6) % 7,
      date: date.toISOString().slice(0, 10),
      entries: [],
    }
  })
}

/** The day `offset` days from today in `days` (0 = today). */
function dayAt(days: ScheduleDay[], offset: number, at: Date = new Date()): ScheduleDay {
  const today = todayInTimezone(TEST_USER.timezone, at)
  const index = days.findIndex((day) => day.date === today) + offset
  const found = days[index]
  if (found === undefined) throw new Error(`no day ${String(offset)} from today`)
  return found
}

function weekSchedule(tonight: Partial<ScheduleEntry> = {}): SchedulePage {
  const days = datedDays()
  const today = dayAt(days, 0)
  const later = dayAt(days, 2)
  return {
    ...EMPTY_SCHEDULE,
    days: days.map((day) => {
      if (day !== today && day !== later) return day
      if (day === today) {
        return {
          ...day,
          entries: [
            scheduleEntry(FRIEREN, {
              air_time_local: '20:00',
              next_episode: 12,
              next_at: '2099-01-01T19:00:00Z',
              following: true,
              list_status: 'watching',
              ...tonight,
            }),
          ],
        }
      }
      if (day === later) {
        return {
          ...day,
          entries: [
            scheduleEntry(APOTHECARY, {
              air_time_local: '22:00',
              next_episode: 2,
              following: true,
              list_status: 'watching',
            }),
            // Not on the viewer's list: the shelf is appointments, not a season.
            scheduleEntry({
              ...APOTHECARY,
              id: 999,
              title: { ...APOTHECARY.title, preferred: 'Unfollowed' },
            }),
          ],
        }
      }
      return day
    }),
  }
}

/** A ready, unwatched episode of the show that aired this week. */
function readyEpisode(overrides: Partial<EpisodeOut> = {}): EpisodeOut {
  return {
    id: 9301,
    number: 7,
    title: 'The Land Where Souls Rest',
    air_at: '2026-09-04T14:00:00Z',
    air_at_estimated: false,
    aired: true,
    still_url: 'https://example.test/still-7.jpg',
    state: 'ready',
    watched: false,
    download_progress: null,
    prepare_progress: null,
    failure_reason: null,
    unavailable_reason: null,
    release: null,
    rendition: null,
    ...overrides,
  }
}

/**
 * One ready, unstarted episode, on the shelf the server decides (owner,
 * 2026-09-17). It is deliberately *not* also in `new_this_week`: the client
 * used to derive this shelf from that one, and nothing should make it work
 * again by accident.
 */
const READY_ONLY: HomePage = {
  continue_watching: [],
  ready_to_watch: [{ anime: FRIEREN, episode: readyEpisode() }],
  behind: [],
  new_this_week: [],
}

/* --- The season the hero is built from -------------------------------- */

/*
 * `EMPTY_SCHEDULE` is Fall 2026, so everything below is a Fall 2026 show. The
 * viewer's list is one entry — Frieren, scored 9, genres Adventure / Drama /
 * Fantasy — which makes those three the top three by weight.
 */

/**
 * Two of the viewer's top three genres, and barely anybody watching it: the
 * show that proves overlap is weighed above popularity.
 */
const KAIJU: AnimeSummary = {
  ...APOTHECARY,
  id: 700001,
  title: {
    romaji: 'Kaijuu no Hanayome',
    english: 'The Kaiju’s Bride',
    native: '怪獣の花嫁',
    preferred: 'The Kaiju’s Bride',
  },
  genres: ['Adventure', 'Fantasy', 'Romance'],
  studio: 'Bones',
  episodes: 12,
  popularity: 900,
  average_score: 74,
  banner_url: 'https://example.test/kaiju-banner.jpg',
  cover_large_url: 'https://example.test/kaiju-large.jpg',
}

/** One genre in common (Drama). Not enough to be offered. */
const HALF_MATCH: AnimeSummary = {
  ...APOTHECARY,
  id: 700002,
  title: { ...APOTHECARY.title, preferred: 'Half a Match' },
  genres: ['Drama', 'Mystery'],
}

/**
 * The ordinary MAL-sourced case: a cover and no banner at all. The frame has
 * nothing 21:9 to fill itself with, which is what the poster hero is for.
 */
const POSTER_ONLY: AnimeSummary = {
  ...APOTHECARY,
  id: 700005,
  title: { ...APOTHECARY.title, preferred: 'No Banner Here' },
  cover_url: 'https://example.test/no-banner.jpg',
  cover_large_url: 'https://example.test/no-banner-large.jpg',
}

/** The model's own pick, for a show airing this season. Not in the grid. */
const SEASON_PICK: AnimeSummary = {
  ...APOTHECARY,
  id: 700003,
  title: { ...APOTHECARY.title, preferred: 'Thousand Autumns' },
  genres: ['Mystery'],
  banner_url: 'https://example.test/autumns-banner.jpg',
}

/** A pick for a show that aired years ago: in the run, never in the hero. */
const OLD_PICK: AnimeSummary = { ...FRIEREN, id: 700004 }

/** A Fall 2026 row, since `EMPTY_SCHEDULE` is that season. */
function seasonRow(
  id: number,
  preferred: string,
  overrides: Partial<AnimeSummary> = {},
): AnimeSummary {
  return { ...APOTHECARY, id, title: { ...APOTHECARY.title, preferred }, ...overrides }
}

/**
 * Two rows as the MAL fallback caches them: no genres until a detail fetch
 * reaches them, which is the production case that emptied the hero. They
 * differ only in how many people are watching, which is what has to order
 * them once there are no genres to go on.
 */
const VIA_MAL = seasonRow(700006, 'Cached via MAL', {
  genres: [],
  source: 'mal',
  popularity: 4_000,
})
const VIA_MAL_OTHER = seasonRow(700007, 'Also via MAL', {
  genres: [],
  source: 'mal',
  popularity: 120_000,
})

/**
 * A show that has both kinds of wide art (owner, 2026-09-13): AniList's
 * 4.75:1 strip, which no frame here will show, and TMDB's 16:9 backdrop,
 * which is what `bannerArt` has to reach for.
 */
const BOTH_KINDS_OF_ART = seasonRow(700013, 'Both Kinds of Art', {
  genres: KAIJU.genres,
  // A poster too, so the frame has a wash to fall back to and "it did not
  // fall back" is worth asserting.
  cover_large_url: 'https://example.test/striped-large.jpg',
  banner_url: 'https://example.test/striped-banner.jpg',
  backdrop_url: 'https://example.test/striped-backdrop.jpg',
})

/** A second enriched show, so a carousel can hold two known shapes. */
const ALSO_ENRICHED = seasonRow(700014, 'Also Enriched', {
  genres: KAIJU.genres,
  cover_large_url: 'https://example.test/also-large.jpg',
  backdrop_url: 'https://example.test/also-backdrop.jpg',
})

/** Two more in-season picks, so a run can try to claim more than its two. */
const PICK_TWO = seasonRow(700008, 'Second Pick', {
  banner_url: 'https://example.test/second-banner.jpg',
})
const PICK_THREE = seasonRow(700009, 'Third Pick', {
  banner_url: 'https://example.test/third-banner.jpg',
})

/*
 * Three season rows with no genre in common with the viewer and no banner, so
 * popularity alone decides the order they are offered in — including the row
 * the catalogue has no number for at all.
 */
const CROWD_FAVOURITE = seasonRow(700010, 'Everyone Is Watching', {
  genres: [],
  popularity: 300_000,
  banner_url: null,
})
const MIDDLING = seasonRow(700011, 'Some Are Watching', {
  genres: [],
  popularity: 6_000,
  banner_url: null,
})
const UNRANKED = seasonRow(700012, 'Nobody Has Said', {
  genres: [],
  popularity: null,
  average_score: null,
  banner_url: null,
})

function seasonSchedule(...shows: AnimeSummary[]): SchedulePage {
  return {
    ...EMPTY_SCHEDULE,
    days: EMPTY_SCHEDULE.days.map((day) =>
      day.weekday === 0 ? { ...day, entries: shows.map((show) => scheduleEntry(show)) } : day,
    ),
  }
}

function recsWith(...picks: AnimeSummary[]): RecsPage {
  return {
    ...RECS_PAGE_EMPTY,
    run: {
      id: 9,
      prompt: null,
      created_at: '2026-09-10T08:00:00Z',
      model: 'claude-opus-5',
      candidate_count: 12,
      picks: picks.map((anime) => ({ anime, case: 'Because you liked the other one.' })),
    },
  }
}

/** One entry, scored, carrying the genres the matcher weighs. */
const MY_LIST: MyListItem[] = [
  { anime: FRIEREN, entry: listEntry({ status: 'watching', score: 9 }) },
]

/** The hero's own frame, by the label the carousel carries. */
function hero(): HTMLElement {
  return screen.getByRole('region', { name: 'Recommended this season' })
}

function heroTitle(): string {
  return screen.getByRole('heading', { level: 1 }).textContent ?? ''
}

/** The one frame the hero draws, whichever treatment it landed on. */
function heroFrame(): HTMLElement {
  return hero().querySelector('.shadow-hero') as HTMLElement
}

/**
 * jsdom decodes nothing, and the hero measures its banner off-frame before
 * deciding what to do with it: the intrinsic size has to be planted on that
 * copy and the load announced by hand. A 16:9 backdrop is the shape that
 * fills the frame; AniList's ~1900×400 is the shape that does not.
 */
function loadBanner(url: string, width = 1920, height = 1080): void {
  const image = hero().querySelector(`img[src="${url}"]`) as HTMLImageElement
  Object.defineProperty(image, 'naturalWidth', { value: width, configurable: true })
  Object.defineProperty(image, 'naturalHeight', { value: height, configurable: true })
  fireEvent.load(image)
}

/**
 * The shows the carousel holds, in order, read off the dots — each of which
 * is labelled with the show it jumps to. Only meaningful for more than one
 * show, since a single-show hero renders no controls at all.
 */
function heroSlides(): string[] {
  const chevrons = ['Previous recommendation', 'Next recommendation']
  const controls = screen.getByRole('button', { name: chevrons[0] }).parentElement as HTMLElement

  return within(controls)
    .getAllByRole('button')
    .map((dot) => dot.getAttribute('aria-label') ?? '')
    .filter((label) => !chevrons.includes(label))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Home hero', () => {
  it('leads with the run’s in-season picks, then ranks the season by genre overlap', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: seasonSchedule(HALF_MATCH, KAIJU) },
      'GET /api/recs': { body: recsWith(SEASON_PICK, OLD_PICK) },
      'GET /api/list': { body: MY_LIST },
    })

    expect(await screen.findByText('Recommended this season')).toBeInTheDocument()
    // The pick the model argued for, and which airs this season, comes first.
    expect(heroTitle()).toBe(SEASON_PICK.title.preferred)

    // Then the season, best overlap first — the one-genre show is ranked
    // last, not turned away. The pick for a 2023 show is out: wrong season.
    expect(heroSlides()).toEqual([
      SEASON_PICK.title.preferred,
      KAIJU.title.preferred,
      HALF_MATCH.title.preferred,
    ])
    expect(
      within(hero()).queryByRole('button', { name: OLD_PICK.title.preferred }),
    ).not.toBeInTheDocument()
  })

  it('still ranks the season’s finished shows, which are on no date (owner, 2026-10-04)', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': {
        body: { ...seasonSchedule(HALF_MATCH), ended: [scheduleEntry(KAIJU)] },
      },
      'GET /api/recs': { body: recsWith(SEASON_PICK) },
      'GET /api/list': { body: MY_LIST },
    })

    await screen.findByText('Recommended this season')
    expect(heroSlides()).toEqual([
      SEASON_PICK.title.preferred,
      KAIJU.title.preferred,
      HALF_MATCH.title.preferred,
    ])
  })

  it('still offers the season when its rows have no genres yet', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      // Everything the MAL fallback cached: a season with no genres on it at
      // all, under a viewer whose list has plenty (the production report).
      'GET /api/schedule': { body: seasonSchedule(VIA_MAL, VIA_MAL_OTHER) },
      'GET /api/recs': { body: recsWith(SEASON_PICK) },
      'GET /api/list': { body: MY_LIST },
    })

    await screen.findByText('Recommended this season')
    // With no genres to weigh, popularity orders them — so the grid's own
    // order is not what comes back.
    expect(heroSlides()).toEqual([
      SEASON_PICK.title.preferred,
      VIA_MAL_OTHER.title.preferred,
      VIA_MAL.title.preferred,
    ])
  })

  it('ranks the season by popularity under genre overlap, with nulls last', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      // Grid order is deliberately none of the three orders below.
      'GET /api/schedule': {
        body: seasonSchedule(MIDDLING, UNRANKED, CROWD_FAVOURITE, KAIJU),
      },
      'GET /api/list': { body: MY_LIST },
    })

    await screen.findByText('Recommended this season')
    expect(heroSlides()).toEqual([
      // Two shared genres beat three hundred thousand viewers.
      KAIJU.title.preferred,
      CROWD_FAVOURITE.title.preferred,
      MIDDLING.title.preferred,
      // A show the catalogue has no number for is not the least popular show
      // in the season, but it cannot be ranked, so it goes last.
      UNRANKED.title.preferred,
    ])
  })

  it('never gives the run more than two of the six slides', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: seasonSchedule(KAIJU) },
      'GET /api/recs': { body: recsWith(SEASON_PICK, PICK_TWO, PICK_THREE) },
      'GET /api/list': { body: MY_LIST },
    })

    await screen.findByText('Recommended this season')
    // Two picks, then the season. The third pick waits for the next run.
    expect(heroSlides()).toEqual([
      SEASON_PICK.title.preferred,
      PICK_TWO.title.preferred,
      KAIJU.title.preferred,
    ])
    expect(
      within(hero()).queryByRole('button', { name: PICK_THREE.title.preferred }),
    ).not.toBeInTheDocument()
  })

  it('says what the show is, in one line, over its widest artwork', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: seasonSchedule(KAIJU) },
      'GET /api/list': { body: MY_LIST },
    })

    expect(await screen.findByText('Recommended this season')).toBeInTheDocument()
    expect(heroTitle()).toBe(KAIJU.title.preferred)
    expect(screen.getByText(KAIJU.title.native as string)).toBeInTheDocument()
    expect(
      screen.getByText('Bones · Fall 2026 · 12 episodes · Adventure, Fantasy, Romance'),
    ).toBeInTheDocument()
    // banner → cover_large → cover, and this show has a banner the frame can
    // be filled with once its shape is known.
    loadBanner(KAIJU.banner_url as string)
    expect(hero().querySelector('img')).toHaveAttribute('src', KAIJU.banner_url)
    expect(screen.getByRole('link', { name: 'Details' })).toHaveAttribute(
      'href',
      `/anime/${String(KAIJU.id)}`,
    )
    // One show is not a carousel.
    expect(screen.queryByRole('button', { name: 'Next recommendation' })).not.toBeInTheDocument()
  })

  it('steps through the shows with the chevrons and the dots', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: seasonSchedule(KAIJU) },
      'GET /api/recs': { body: recsWith(SEASON_PICK) },
      'GET /api/list': { body: MY_LIST },
    })

    await screen.findByText('Recommended this season')
    const user = userEvent.setup()
    expect(heroTitle()).toBe(SEASON_PICK.title.preferred)

    await user.click(screen.getByRole('button', { name: 'Next recommendation' }))
    expect(heroTitle()).toBe(KAIJU.title.preferred)

    // Wraps rather than stopping dead at the end.
    await user.click(screen.getByRole('button', { name: 'Next recommendation' }))
    expect(heroTitle()).toBe(SEASON_PICK.title.preferred)

    await user.click(screen.getByRole('button', { name: 'Previous recommendation' }))
    expect(heroTitle()).toBe(KAIJU.title.preferred)

    // And the dots jump straight to one.
    await user.click(within(hero()).getByRole('button', { name: SEASON_PICK.title.preferred }))
    expect(heroTitle()).toBe(SEASON_PICK.title.preferred)
    expect(
      within(hero()).getByRole('button', { name: SEASON_PICK.title.preferred }),
    ).toHaveAttribute('aria-current', 'true')
  })

  it('keeps the chevrons off the artwork, in the action row beside the dots', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: seasonSchedule(KAIJU) },
      'GET /api/recs': { body: recsWith(SEASON_PICK) },
      'GET /api/list': { body: MY_LIST },
    })

    await screen.findByText('Recommended this season')
    const previous = screen.getByRole('button', { name: 'Previous recommendation' })
    const next = screen.getByRole('button', { name: 'Next recommendation' })
    const firstDot = within(hero()).getByRole('button', { name: SEASON_PICK.title.preferred })
    const lastDot = within(hero()).getByRole('button', { name: KAIJU.title.preferred })

    // Not over the eyebrow, the title or the art: the frame holds the image
    // and the title block, and nothing else.
    const frame = hero().querySelector('img')?.parentElement as HTMLElement
    expect(frame).not.toContainElement(previous)
    expect(frame).not.toContainElement(next)

    // One control, read left to right: ‹ • • ›
    const controls = previous.parentElement as HTMLElement
    expect(controls).toContainElement(firstDot)
    expect(controls).toContainElement(next)
    expect(previous.compareDocumentPosition(firstDot)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(lastDot.compareDocumentPosition(next)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it('puts the show on the list as planned, and then says so', async () => {
    const fetchMock = renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: seasonSchedule(KAIJU) },
      'GET /api/list': { body: MY_LIST },
      'PUT /api/list/700001': {
        body: listEntry({ anime_id: KAIJU.id, status: 'planned', progress: 0 }),
      },
    })

    await screen.findByText('Recommended this season')
    await userEvent.click(screen.getByRole('button', { name: 'Add to list' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('PUT /api/list/700001')
    })
    expect(jsonBodyOf(callTo(fetchMock, '/api/list/700001'))).toEqual({ status: 'planned' })

    // The card stays where it was and changes what it offers.
    expect(await screen.findByRole('button', { name: 'On your list' })).toBeDisabled()
    expect(heroTitle()).toBe(KAIJU.title.preferred)
  })

  it('falls back to the season itself when the list has no genres to go on', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: seasonSchedule(HALF_MATCH, KAIJU) },
      'GET /api/list': { body: [] },
    })

    await screen.findByText('Recommended this season')
    // Nothing to filter by, so both shows are offered — the one with a banner
    // leads, since that is the only art the frame can be filled with.
    expect(heroTitle()).toBe(KAIJU.title.preferred)
    expect(
      within(hero()).getByRole('button', { name: HALF_MATCH.title.preferred }),
    ).toBeInTheDocument()
  })

  it('leads with the shows that have a banner, and frames the rest as posters', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      // Season order puts the banner-less show first; the hero reorders it.
      'GET /api/schedule': { body: seasonSchedule(HALF_MATCH, KAIJU) },
      'GET /api/list': { body: [] },
    })

    await screen.findByText('Recommended this season')
    const dots = within(hero()).getAllByRole('button', { name: /Kaiju|Half/ })
    expect(dots.map((dot) => dot.getAttribute('aria-label'))).toEqual([
      KAIJU.title.preferred,
      HALF_MATCH.title.preferred,
    ])

    // A 16:9 banner fills the frame, and nothing is blurred.
    loadBanner(KAIJU.banner_url as string)
    expect(hero().querySelector('img')).toHaveAttribute('src', KAIJU.banner_url)
    expect(hero().querySelector('[data-hero-backdrop]')).toBeNull()
  })

  it('fills the frame with the TMDB backdrop, not the AniList strip', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: seasonSchedule(BOTH_KINDS_OF_ART) },
      'GET /api/list': { body: [] },
    })

    await screen.findByText('Recommended this season')
    // The strip is never even asked for: nothing in the hero points at it.
    expect(hero().querySelector(`img[src="${BOTH_KINDS_OF_ART.banner_url as string}"]`)).toBeNull()

    loadBanner(BOTH_KINDS_OF_ART.backdrop_url as string)
    expect(hero().querySelector('img')).toHaveAttribute('src', BOTH_KINDS_OF_ART.backdrop_url)
    // 16:9 fills, so there is no wash behind it.
    expect(hero().querySelector('[data-hero-backdrop]')).toBeNull()
  })

  it('keeps one frame of the same size on every slide', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: seasonSchedule(KAIJU, SEASON_PICK, POSTER_ONLY) },
      'GET /api/list': { body: [] },
    })

    await screen.findByText('Recommended this season')
    const user = userEvent.setup()
    expect(heroSlides()).toHaveLength(3)

    // Three shows, three treatments: a 16:9 banner that fills the frame, an
    // AniList strip that cannot, and a show with no banner at all.
    const shapes = new Set<string>()
    const shows = [KAIJU, SEASON_PICK, POSTER_ONLY]
    // AniList's strip for the season pick, a TMDB-shaped backdrop for the rest.
    const shape = (anime: AnimeSummary): [number, number] =>
      anime.id === SEASON_PICK.id ? [1900, 400] : [1920, 1080]

    for (const title of heroSlides()) {
      const anime = shows.find((show) => show.title.preferred === title) as AnimeSummary
      if (anime.banner_url != null) loadBanner(anime.banner_url, ...shape(anime))

      // Only the backdrop-shaped banner fills the frame; the other two are
      // washed — and the frame is the same box in all three cases.
      const washed = hero().querySelector('[data-hero-backdrop]') !== null
      expect(washed).toBe(anime.id !== KAIJU.id)

      const frame = heroFrame()
      shapes.add(`${frame.className}|${frame.style.aspectRatio}`)
      await user.click(screen.getByRole('button', { name: 'Next recommendation' }))
    }

    // One frame, one size — the owner's "all heroes need to be in the same
    // size" (2026-09-12). Nothing overrides the 21:9 with a measured ratio.
    expect(shapes.size).toBe(1)
    expect([...shapes][0]).toContain('aspect-[21/9]')
    expect([...shapes][0]).toMatch(/\|$/)
  })

  /*
   * The rotation itself, which is what the owner saw break (2026-09-13, in
   * Safari on production): "semi-transparent posters", every eight seconds, on
   * a season where every show has a backdrop. The shape was measured per slide
   * and held in the frame's own state, so each rotation began at "shape
   * unknown" — the blurred wash — and swapped to the picture a moment later.
   */

  it('shows a known backdrop at once, with no wash on any rotation', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: seasonSchedule(BOTH_KINDS_OF_ART, ALSO_ENRICHED) },
      'GET /api/list': { body: [] },
    })

    await screen.findByText('Recommended this season')
    const user = userEvent.setup()
    const backdropOf = (title: string): string =>
      [BOTH_KINDS_OF_ART, ALSO_ENRICHED].find((show) => show.title.preferred === title)
        ?.backdrop_url as string

    // Nothing is measured and nothing is washed, on this slide or the next:
    // the catalogue said which art is a backdrop, and a backdrop is 16:9.
    for (const title of heroSlides()) {
      expect(heroTitle()).toBe(title)
      expect(hero().querySelector('[data-hero-backdrop]')).toBeNull()
      expect(hero().querySelector('[data-hero-poster]')).toBeNull()
      expect(hero().querySelector('img')).toHaveAttribute('src', backdropOf(title))
      expect(hero().querySelector('[data-aspect-probe]')).toBeNull()

      await user.click(screen.getByRole('button', { name: 'Next recommendation' }))
    }
  })

  it('measures every slide up front, not one rotation at a time', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: seasonSchedule(KAIJU, SEASON_PICK) },
      'GET /api/list': { body: [] },
    })

    await screen.findByText('Recommended this season')
    const user = userEvent.setup()
    const order = heroSlides()
    const slide = (at: number): string => order[at] as string
    const bannerOf = (title: string): string =>
      [KAIJU, SEASON_PICK].find((show) => show.title.preferred === title)?.banner_url as string

    // Both slides' banners are being measured off-frame, including the one
    // that is not on screen — six shows used to mean six probes in a row,
    // each starting from the wash.
    const probed = [...hero().querySelectorAll('[data-aspect-probe] img')].map((image) =>
      image.getAttribute('src'),
    )
    expect(new Set(probed)).toEqual(new Set(order.map(bannerOf)))

    // So the shape of the next slide is known before it is the next slide:
    // stepping to it lands on the picture, not on the wash.
    loadBanner(bannerOf(slide(1)))
    await user.click(screen.getByRole('button', { name: 'Next recommendation' }))

    expect(heroTitle()).toBe(slide(1))
    expect(hero().querySelector('[data-hero-backdrop]')).toBeNull()
    expect(hero().querySelector('img')).toHaveAttribute('src', bannerOf(slide(1)))
  })

  it('warms the next slide’s pixels one step ahead, and only the next', async () => {
    const warmed: string[] = []
    class CountedImage {
      set src(url: string) {
        warmed.push(url)
      }
    }
    vi.stubGlobal('Image', CountedImage)

    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: seasonSchedule(BOTH_KINDS_OF_ART, KAIJU, POSTER_ONLY) },
      'GET /api/list': { body: [] },
    })

    await screen.findByText('Recommended this season')
    const order = heroSlides()
    const slide = (at: number): string => order[at] as string
    expect(order).toHaveLength(3)

    // What each slide's frame will actually paint: the backdrop where the
    // shape is known, the poster where the frame is going to wash an
    // unmeasured strip or has no wide art at all.
    const paints: Record<string, string> = {
      [BOTH_KINDS_OF_ART.title.preferred]: BOTH_KINDS_OF_ART.backdrop_url as string,
      [KAIJU.title.preferred]: KAIJU.cover_large_url as string,
      [POSTER_ONLY.title.preferred]: POSTER_ONLY.cover_large_url as string,
    }

    // One slide ahead, not the whole season.
    expect(warmed).toEqual([paints[slide(1)]])

    // M22 T15: the season hero no longer advances itself, so the step is a
    // press of ›, not the eight seconds it used to wait.
    fireEvent.click(screen.getByRole('button', { name: 'Next recommendation' }))
    expect(heroTitle()).toBe(slide(1))
    // The slide that just arrived was already fetched; the one after it is
    // what is being fetched now.
    expect(warmed).toEqual([paints[slide(1)], paints[slide(2)]])
  })

  it('never moves by itself: only ‹ › and the dots change the slide', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: seasonSchedule(BOTH_KINDS_OF_ART, KAIJU, POSTER_ONLY) },
      'GET /api/list': { body: [] },
    })

    await screen.findByText('Recommended this season')
    const order = heroSlides()
    expect(heroTitle()).toBe(order[0])

    vi.useFakeTimers()
    try {
      // The new hero never rotates by itself, and the fallback now matches it
      // (M22 T15): what used to be several eight-second turns changes nothing.
      act(() => {
        vi.advanceTimersByTime(60_000)
      })
      expect(heroTitle()).toBe(order[0])
    } finally {
      vi.useRealTimers()
    }

    fireEvent.click(screen.getByRole('button', { name: order[2] as string }))
    expect(heroTitle()).toBe(order[2])
  })

  it('never stretches a poster across the frame when a show has no banner', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: seasonSchedule(POSTER_ONLY) },
      'GET /api/list': { body: [] },
    })

    await screen.findByText('Recommended this season')
    expect(heroTitle()).toBe(POSTER_ONLY.title.preferred)

    // A wash rather than a picture: the cover blurred and darkened to fill the
    // 21:9 frame, with the crisp 2:3 poster laid over it beside the title.
    const backdrop = hero().querySelector('[data-hero-backdrop]')
    expect(backdrop).toHaveAttribute('src', POSTER_ONLY.cover_large_url)
    expect(backdrop).toHaveClass('blur-[40px]')

    const poster = hero().querySelector('[data-hero-poster]') as HTMLElement
    expect(poster.querySelector('img')).toHaveAttribute('src', POSTER_ONLY.cover_large_url)
    expect(poster.firstElementChild).toHaveClass('aspect-[2/3]')
  })

  it('leaves out shows the viewer already follows', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': {
        body: seasonSchedule({ ...KAIJU, list_status: 'watching' }, HALF_MATCH),
      },
      'GET /api/list': { body: [] },
    })

    await screen.findByText('Recommended this season')
    expect(heroTitle()).toBe(HALF_MATCH.title.preferred)
    expect(
      within(hero()).queryByRole('button', { name: KAIJU.title.preferred }),
    ).not.toBeInTheDocument()
  })

  it('heads the page instead of framing nothing when the season offers none', async () => {
    renderHome({ 'GET /api/home': { body: HOME_PAGE } })

    expect(await screen.findByRole('heading', { level: 1, name: 'Home' })).toBeInTheDocument()
    expect(screen.queryByText('Recommended this season')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('region', { name: 'Recommended this season' }),
    ).not.toBeInTheDocument()
  })
})

describe('the episode card’s art (owner, 2026-09-12)', () => {
  /** The tile on "Continue watching", which is the card under test. */
  function tile(): HTMLElement {
    return within(shelf('Continue watching')).getAllByRole('link')[0] as HTMLElement
  }

  /** The off-frame copy of the banner the card measures before showing it. */
  function probe(): HTMLImageElement {
    return tile().querySelector(`img[src="${String(FRIEREN.banner_url)}"]`) as HTMLImageElement
  }

  /** jsdom decodes nothing: the intrinsic size is planted and the load announced. */
  function load(image: HTMLImageElement, width: number, height: number): void {
    Object.defineProperty(image, 'naturalWidth', { value: width, configurable: true })
    Object.defineProperty(image, 'naturalHeight', { value: height, configurable: true })
    fireEvent.load(image)
  }

  async function renderCard(episode: Partial<EpisodeOut> = {}): Promise<void> {
    renderHome({
      'GET /api/home': {
        body: {
          ...EMPTY_HOME,
          continue_watching: [
            { ...CONTINUE_FRIEREN, episode: { ...CONTINUE_FRIEREN.episode, ...episode } },
          ],
        },
      },
    })
    await screen.findByRole('heading', { level: 2, name: 'Continue watching' })
  }

  it('shows the episode’s own still when TMDB has one', async () => {
    await renderCard({ still_url: 'https://example.test/still-5.jpg' })

    const images = tile().querySelectorAll('img')
    expect(images).toHaveLength(1)
    expect(images[0]).toHaveAttribute('src', 'https://example.test/still-5.jpg')
    // Nothing to frame around: the still is the picture.
    expect(tile().querySelector('[data-hero-backdrop]')).toBeNull()
  })

  it('frames the poster rather than zooming into a 4.75:1 banner', async () => {
    await renderCard()

    // AniList ships ~1900 × 400; `object-cover` in a 16:9 card shows a sliver.
    load(probe(), 1900, 400)

    expect(tile().querySelector(`img[src="${String(FRIEREN.banner_url)}"]`)).toBeNull()
    const backdrop = tile().querySelector('[data-hero-backdrop]')
    expect(backdrop).toHaveAttribute('src', FRIEREN.cover_large_url)
    expect(backdrop).toHaveClass('blur-[40px]')

    // And the crisp poster over the wash, at its own 2:3 ratio.
    const poster = tile().querySelector('[data-hero-poster]') as HTMLElement
    expect(poster.querySelector('img')).toHaveAttribute('src', FRIEREN.cover_large_url)
    expect(poster.firstElementChild).toHaveClass('aspect-[2/3]')
    // The card is the same card: still 16:9, still carrying its bar.
    expect(stillFrame(tile())).not.toBeNull()
    expect(progressOf(tile())).toBe('53')
  })

  it('fills the card with a banner that is a 16:9 backdrop', async () => {
    await renderCard()

    load(probe(), 1920, 1080)

    const images = tile().querySelectorAll('img')
    expect(images).toHaveLength(1)
    expect(images[0]).toHaveAttribute('src', FRIEREN.banner_url)
    expect(tile().querySelector('[data-hero-backdrop]')).toBeNull()
  })

  it('draws a TMDB backdrop at once, without a poster wash first', async () => {
    const backdrop = 'https://example.test/frieren-backdrop.jpg'
    renderHome({
      'GET /api/home': {
        body: {
          ...EMPTY_HOME,
          continue_watching: [
            { ...CONTINUE_FRIEREN, anime: { ...FRIEREN, backdrop_url: backdrop } },
          ],
        },
      },
    })
    await screen.findByRole('heading', { level: 2, name: 'Continue watching' })

    // The card asks the same three sources the hero does (owner, 2026-09-13):
    // `backdrop_url` is 16:9 by construction, so there is nothing to measure
    // and nothing to wash while it waits.
    expect(tile().querySelector('[data-aspect-probe]')).toBeNull()
    expect(tile().querySelector('[data-hero-backdrop]')).toBeNull()
    expect(tile().querySelector('[data-hero-poster]')).toBeNull()

    const images = tile().querySelectorAll('img')
    expect(images).toHaveLength(1)
    expect(images[0]).toHaveAttribute('src', backdrop)
    expect(stillFrame(tile())).not.toBeNull()
  })
})

describe('Home shelves', () => {
  it('opens with what the viewer stopped in the middle of (FR-W1)', async () => {
    renderHome({ 'GET /api/home': { body: HOME_PAGE_CONTINUE } })

    await screen.findByRole('heading', { level: 2, name: 'Continue watching' })
    const tiles = within(shelf('Continue watching')).getAllByRole('link')
    expect(tiles).toHaveLength(1)

    const tile = tiles[0] as HTMLElement
    expect(tile).toHaveAccessibleName(`Resume ${FRIEREN.title.preferred} episode 5`)
    expect(tile).toHaveAttribute('href', `/watch/${String(CONTINUE_FRIEREN.episode.id)}`)
    expect(within(tile).getByText('Episode 5 · 11 min left')).toBeInTheDocument()
    // 754 s into 1436: the white strip says how far, to the pixel.
    expect(progressOf(tile)).toBe('53')
    // No episode still on this one, and nothing yet knows what shape the
    // show's banner is: the poster treatment holds the card until it does.
    expect(tile.querySelector('[data-hero-backdrop]')).toHaveAttribute(
      'src',
      FRIEREN.cover_large_url,
    )
  })

  it('says what it can when nothing recorded the episode’s length', async () => {
    renderHome({ 'GET /api/home': { body: HOME_PAGE_CONTINUE_NO_DURATION } })

    await screen.findByRole('heading', { level: 2, name: 'Continue watching' })
    const tile = within(shelf('Continue watching')).getAllByRole('link')[0] as HTMLElement
    expect(within(tile).getByText('Episode 5 · In progress')).toBeInTheDocument()
    // No percentage invented from a length nobody knows.
    expect(progressOf(tile)).toBeUndefined()
  })

  it('says when the only copy to resume is the trip copy on this device (FR-A12)', async () => {
    const episode = { ...CONTINUE_FRIEREN.episode, state: 'not_wanted' as const, rendition: null }
    renderHome({
      'GET /api/home': {
        body: {
          ...HOME_PAGE_CONTINUE,
          continue_watching: [{ ...CONTINUE_FRIEREN, episode, on_device: true }],
        },
      },
    })

    await screen.findByRole('heading', { level: 2, name: 'Continue watching' })
    const tile = within(shelf('Continue watching')).getAllByRole('link')[0] as HTMLElement
    expect(within(tile).getByText('Episode 5 · 11 min left · On this device')).toBeInTheDocument()
    // Opens the player as any resume does; the player picks the device copy.
    expect(tile).toHaveAttribute('href', `/watch/${String(episode.id)}`)
    expect(progressOf(tile)).toBe('53')
  })

  it('renders the "Ready to watch" shelf the server decides', async () => {
    renderHome({
      'GET /api/home': {
        body: {
          ...EMPTY_HOME,
          continue_watching: [CONTINUE_FRIEREN],
          ready_to_watch: [{ anime: APOTHECARY, episode: readyEpisode({ id: 9302, number: 2 }) }],
        },
      },
    })

    await screen.findByRole('heading', { level: 2, name: 'Ready to watch' })
    const ready = within(shelf('Ready to watch')).getAllByRole('link')

    expect(ready).toHaveLength(1)
    expect(ready[0]).toHaveAccessibleName(`Play ${APOTHECARY.title.preferred} episode 2`)
    // "Play", not "Resume": no position, so no clock and no strip either.
    expect(within(ready[0] as HTMLElement).getByText('Episode 2')).toBeInTheDocument()
    expect(progressOf(ready[0] as HTMLElement)).toBeUndefined()
    // M22: Ready to watch is a rail of 2:3 posters (the approved mock), so
    // the card is the show's key visual — this show has none, so the poster's
    // placeholder — and never the episode's still.
    const card = ready[0] as HTMLElement
    expect(card.querySelector('img[src="https://example.test/still-7.jpg"]')).toBeNull()
    expect(card.querySelector('.aspect-\\[2\\/3\\] .art-placeholder')).not.toBeNull()

    // And the started one is on the shelf above, once.
    expect(within(shelf('Continue watching')).getAllByRole('link')).toHaveLength(1)
  })

  it('labels the tiles of a show in an open rewatch pass "Rewatch"', async () => {
    renderHome({
      'GET /api/home': {
        body: {
          ...EMPTY_HOME,
          continue_watching: [{ ...CONTINUE_FRIEREN, in_rewatch: true }],
          ready_to_watch: [
            {
              anime: FRIEREN,
              episode: readyEpisode({ id: 9303, number: 6 }),
              in_rewatch: true,
            },
            { anime: APOTHECARY, episode: readyEpisode({ id: 9302, number: 2 }) },
          ],
        },
      },
    })

    await screen.findByRole('heading', { level: 2, name: 'Ready to watch' })
    const resumed = within(shelf('Continue watching')).getAllByRole('link')[0] as HTMLElement
    expect(within(resumed).getByText('Rewatch')).toBeInTheDocument()
    expect(within(resumed).getByText('Episode 5 · 11 min left')).toBeInTheDocument()
    // The label is beside the line, not in the tile's name: the press is the same.
    expect(resumed).toHaveAccessibleName(`Resume ${FRIEREN.title.preferred} episode 5`)

    const ready = within(shelf('Ready to watch')).getAllByRole('link')
    expect(within(ready[0] as HTMLElement).getByText('Rewatch')).toBeInTheDocument()
    // A show with no pass, or a row from a server that never sent the field.
    expect(within(ready[1] as HTMLElement).queryByText('Rewatch')).not.toBeInTheDocument()
  })

  it('shows no "Rewatch" label when the pass is not open', async () => {
    renderHome({
      'GET /api/home': {
        body: {
          ...EMPTY_HOME,
          continue_watching: [{ ...CONTINUE_FRIEREN, in_rewatch: false }],
        },
      },
    })

    await screen.findByRole('heading', { level: 2, name: 'Continue watching' })
    const tile = within(shelf('Continue watching')).getAllByRole('link')[0] as HTMLElement
    expect(within(tile).queryByText('Rewatch')).not.toBeInTheDocument()
  })

  it('no longer builds "Ready to watch" out of this week’s episodes', async () => {
    // The bug (owner, 2026-09-17): the shelf was `new_this_week` filtered for
    // the ready, unstarted rows, so it silently required the episode to have
    // aired in the last seven days — and a ready episode of an older show
    // could not reach the page at all. The server sends the shelf now; a ready
    // episode that is only in the week's list is the week's, not this shelf's.
    renderHome({
      'GET /api/home': {
        body: {
          ...EMPTY_HOME,
          new_this_week: [{ anime: FRIEREN, episode: readyEpisode({ id: 9401, number: 8 }) }],
        },
      },
    })

    await screen.findByText(/Add a show from Browse/)
    expect(screen.queryByRole('heading', { name: 'Ready to watch' })).not.toBeInTheDocument()
  })

  it('offers a ready episode of a show that stopped airing weeks ago', async () => {
    // The owner's case: One-Room TA aired 2026-08-27, two episodes ready, and
    // nothing on Home mentioned either of them.
    renderHome({ 'GET /api/home': { body: READY_ONLY } })

    await screen.findByRole('heading', { level: 2, name: 'Ready to watch' })
    const ready = within(shelf('Ready to watch')).getAllByRole('link')

    expect(ready).toHaveLength(1)
    expect(ready[0]).toHaveAccessibleName(`Play ${FRIEREN.title.preferred} episode 7`)
  })

  it('frames a still-less tile in the show’s own artwork', async () => {
    // The same fallback the show page's rows take: no still, no backdrop, so
    // the key visual carries the tile (this one washed, as a shelf can afford).
    renderHome({
      'GET /api/home': {
        body: {
          ...EMPTY_HOME,
          ready_to_watch: [{ anime: FRIEREN, episode: readyEpisode({ still_url: null }) }],
        },
      },
    })

    await screen.findByRole('heading', { level: 2, name: 'Ready to watch' })
    const tile = within(shelf('Ready to watch')).getAllByRole('link')[0] as HTMLElement

    // M22: the Ready card is the poster itself rather than a wash around it.
    expect(tile.querySelector('img')).toHaveAttribute('src', FRIEREN.cover_large_url)
  })

  it('shows no "Continue watching" shelf when nothing was started', async () => {
    renderHome({ 'GET /api/home': { body: READY_ONLY } })

    await screen.findByRole('heading', { level: 2, name: 'Ready to watch' })
    expect(screen.queryByRole('heading', { name: 'Continue watching' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Play .* episode 7/ })).toHaveAttribute(
      'href',
      '/watch/9301',
    )
  })

  it('has no hero and no shelves when the list is empty', async () => {
    renderHome({ 'GET /api/home': { body: EMPTY_HOME } })

    expect(await screen.findByText(/Add a show from Browse/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Browse the catalogue' })).toHaveAttribute(
      'href',
      '/search',
    )
    expect(screen.getByRole('heading', { level: 1, name: 'Home' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { level: 2 })).not.toBeInTheDocument()
  })

  it('marks tonight’s broadcast and nothing else', async () => {
    renderHome({
      // Nothing has aired yet this week, so every card is still an appointment.
      'GET /api/home': { body: { ...HOME_PAGE_CONTINUE, new_this_week: [] } },
      'GET /api/schedule': { body: weekSchedule() },
    })

    await screen.findByRole('heading', { level: 2, name: 'Airing this week' })
    const week = within(shelf('Airing this week'))

    expect(week.getByText('Tonight')).toBeInTheDocument()
    expect(week.getAllByText('Tonight')).toHaveLength(1)
    expect(week.getByText(WEEKDAY_LABELS[(TODAY + 2) % 7] as string)).toBeInTheDocument()
    expect(week.getByText('20:00')).toBeInTheDocument()
    expect(week.getByText('Episode 12')).toBeInTheDocument()
    // A show the viewer does not follow keeps no appointment.
    expect(week.queryByText('Unfollowed')).not.toBeInTheDocument()
    expect(week.getByRole('link', { name: 'Full schedule' })).toHaveAttribute('href', '/schedule')
  })

  it('carries no acquisition state at all (owner, 2026-09-13)', async () => {
    // The shelf used to label every tile with the episode's state, which on a
    // real list read "Not fetched" — Arc's resting state, and jargon nobody
    // outside the Show page needs. A broadcast time and the episode is the
    // whole card now.
    renderHome({
      'GET /api/home': { body: READY_ONLY },
      'GET /api/schedule': { body: weekSchedule() },
    })

    await screen.findByRole('heading', { level: 2, name: 'Airing this week' })
    const week = within(shelf('Airing this week'))

    expect(week.queryByText('Ready')).not.toBeInTheDocument()
    expect(week.queryByText('Not fetched')).not.toBeInTheDocument()
    expect(week.queryByText('Arc will search at 20:00')).not.toBeInTheDocument()
    expect(week.queryByText('Waiting for a release')).not.toBeInTheDocument()
    expect(week.queryByText('Watched')).not.toBeInTheDocument()
    // …and what is left is still the appointment.
    expect(week.getByText('20:00')).toBeInTheDocument()
    expect(week.getByText('Episode 12')).toBeInTheDocument()
  })

  it('never ticks an appointment that has not happened yet (owner, 2026-09-17)', async () => {
    // The bug: the tick was looked up by *show* in the week's episodes, so
    // Friday's slot read "Episode 23 ✓ Watched" off last week's episode 22.
    // The server now answers about the episode the card names, and sends null
    // for one that has not aired — whatever the viewer has watched of the show.
    renderHome({
      'GET /api/home': {
        body: {
          ...EMPTY_HOME,
          new_this_week: [
            // Episode 11 of the same show, watched: the row the page used to
            // read the tick off.
            {
              anime: FRIEREN,
              episode: readyEpisode({ id: 9501, number: 11, watched: true }),
            },
          ],
        },
      },
      'GET /api/schedule': { body: weekSchedule() },
    })

    await screen.findByRole('heading', { level: 2, name: 'Airing this week' })
    const week = within(shelf('Airing this week'))

    expect(week.getByText('Episode 12')).toBeInTheDocument()
    expect(week.queryByText('Watched')).not.toBeInTheDocument()
  })

  it('ticks an appointment whose own episode the viewer has watched (FR-W5)', async () => {
    // Tonight's broadcast, already aired and already seen: the server says so
    // on the slot itself, and the card is the only thing that has to render it.
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: weekSchedule({ watched: true }) },
    })

    await screen.findByRole('heading', { level: 2, name: 'Airing this week' })
    const week = within(shelf('Airing this week'))

    expect(week.getByText('Watched')).toBeInTheDocument()
    expect(week.getAllByText('Watched')).toHaveLength(1)
  })

  /** A followed Frieren slot on `day`, naming `episode`. */
  function frierenOn(day: ScheduleDay, episode: number, extra: Partial<ScheduleEntry> = {}) {
    return {
      ...day,
      entries: [
        scheduleEntry(FRIEREN, {
          air_time_local: '20:00',
          next_episode: episode,
          following: true,
          list_status: 'watching',
          ...extra,
        }),
      ],
    }
  }

  function withSlots(days: ScheduleDay[], slots: Map<ScheduleDay, ScheduleDay>): SchedulePage {
    return { ...EMPTY_SCHEDULE, days: days.map((day) => slots.get(day) ?? day) }
  }

  it('shows the next broadcast, not one that aired yesterday (owner, 2026-10-04)', async () => {
    const days = datedDays()
    const yesterday = days.findIndex((day) => day === dayAt(days, 0)) - 1
    const slots = new Map([[dayAt(days, 6), frierenOn(dayAt(days, 6), 12)]])
    const aired = yesterday >= 0 ? days[yesterday] : undefined
    if (aired !== undefined) slots.set(aired, frierenOn(aired, 11, { watched: true }))
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: withSlots(days, slots) },
    })

    await screen.findByRole('heading', { level: 2, name: 'Airing this week' })
    const week = within(shelf('Airing this week'))

    expect(week.getByText('Episode 12')).toBeInTheDocument()
    expect(week.getByText(WEEKDAY_LABELS[(TODAY + 6) % 7] as string)).toBeInTheDocument()
    expect(week.queryByText('Episode 11')).not.toBeInTheDocument()
    expect(week.queryByText('Watched')).not.toBeInTheDocument()
  })

  it('keeps tomorrow’s broadcast as tomorrow’s appointment', async () => {
    const days = datedDays()
    const tomorrow = dayAt(days, 1)
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: withSlots(days, new Map([[tomorrow, frierenOn(tomorrow, 5)]])) },
    })

    await screen.findByRole('heading', { level: 2, name: 'Airing this week' })
    const week = within(shelf('Airing this week'))

    expect(week.getByText(WEEKDAY_LABELS[(TODAY + 1) % 7] as string)).toBeInTheDocument()
    expect(week.getByText('Episode 5')).toBeInTheDocument()
    expect(week.queryByText('Tonight')).not.toBeInTheDocument()
  })

  it.each([
    ['Saturday', '2026-10-10T10:00:00Z'],
    ['Sunday', '2026-10-11T10:00:00Z'],
  ])('on a %s, takes next Monday rather than the one that aired', async (_, now) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(now))
    const days = datedDays()
    // Monday 5 Oct aired; Monday 12 Oct is ahead. Both are in the response.
    const thisMonday = days[0]
    const nextMonday = days.find((day) => day.date === '2026-10-12')
    if (thisMonday === undefined || nextMonday === undefined) throw new Error('fixture')
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': {
        body: withSlots(
          days,
          new Map([
            [thisMonday, frierenOn(thisMonday, 1, { watched: true })],
            [nextMonday, frierenOn(nextMonday, 2)],
          ]),
        ),
      },
    })

    await screen.findByRole('heading', { level: 2, name: 'Airing this week' })
    const week = within(shelf('Airing this week'))

    expect(week.getByText('Episode 2')).toBeInTheDocument()
    expect(week.getByText('Monday')).toBeInTheDocument()
    expect(week.queryByText('Episode 1')).not.toBeInTheDocument()
    expect(week.queryByText('Watched')).not.toBeInTheDocument()
    vi.useRealTimers()
  })

  it('counts what has piled up in prose, with no badge on the artwork', async () => {
    renderHome({ 'GET /api/home': { body: HOME_PAGE } })

    await screen.findByRole('heading', { level: 2, name: 'Catch up' })
    const catchUp = within(shelf('Catch up'))

    expect(catchUp.getByText('Fall 2023 · 4 episodes behind')).toBeInTheDocument()
    expect(catchUp.getByRole('link', { name: /Frieren/ })).toHaveAttribute(
      'href',
      `/anime/${String(FRIEREN.id)}`,
    )
    // The design keeps the status control off the tile.
    expect(catchUp.queryByRole('combobox')).not.toBeInTheDocument()
  })

  it('shows the latest recommendation run’s picks', async () => {
    renderHome({
      'GET /api/home': { body: HOME_PAGE },
      'GET /api/recs': { body: RECS_PAGE },
    })

    await screen.findByRole('heading', { level: 2, name: 'Picked for you' })
    const picks = within(shelf('Picked for you'))
    expect(picks.getByText('From your latest recommendation run.')).toBeInTheDocument()
    expect(picks.getByRole('link', { name: 'Recommendations' })).toHaveAttribute('href', '/recs')
  })

  it('hides the picks shelf when no run has ever been made', async () => {
    renderHome({ 'GET /api/home': { body: HOME_PAGE } })

    await screen.findByRole('heading', { level: 2, name: 'Catch up' })
    expect(screen.queryByRole('heading', { name: 'Picked for you' })).not.toBeInTheDocument()
  })
})

describe('Home failures', () => {
  it('reports a failure to build the page', async () => {
    renderHome({ 'GET /api/home': { status: 500, body: { detail: 'boom' } } })

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your home page.')
  })

  it('offers a retry that asks for the page again', async () => {
    const fetchMock = renderHome({ 'GET /api/home': { status: 500, body: { detail: 'boom' } } })

    await screen.findByRole('alert')
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock).filter((path) => path === 'GET /api/home')).toHaveLength(2)
    })
  })

  it('still shows the API status when /api/health responds', async () => {
    renderHome({ 'GET /api/home': { body: EMPTY_HOME } })

    await screen.findByText(/Add a show from Browse/)

    expect(await screen.findByText('API: ok')).toBeInTheDocument()
    expect(screen.getByText('0.1.0 · dev')).toBeInTheDocument()
    // No TMDB key on this deployment, so no attribution line to carry.
    expect(screen.queryByText(/not endorsed or certified by TMDB/)).not.toBeInTheDocument()
  })

  it("carries TMDB's attribution when the deployment has a key", async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/health': { body: { ...HEALTH, tmdb_enabled: true } },
    })

    await screen.findByText(/Add a show from Browse/)
    expect(
      await screen.findByText(
        'This product uses the TMDB API but is not endorsed or certified by TMDB.',
      ),
    ).toBeInTheDocument()
  })

  it('shows "API: unreachable" when the API cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    const router = createMemoryRouter([{ path: '/', element: <Home /> }], {
      initialEntries: ['/'],
    })
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    )

    // The shared query defaults retry once with a ~1s backoff, so allow for that.
    expect(await screen.findByText('API: unreachable', {}, { timeout: 5000 })).toBeInTheDocument()
  })
})

/** The demo account's first-visit strip went with the demo (M21). */
describe('Home — no first-visit strip', () => {
  it('says nothing about a tour to any account', async () => {
    renderHome({ 'GET /api/home': { body: EMPTY_HOME } })

    await screen.findByText(/Add a show from Browse/)
    expect(screen.queryByText('New here?')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'See how Arc works' })).not.toBeInTheDocument()
  })
})

/**
 * The failure banner (spec FR-W6, M16, owner 2026-09-12). Three things are
 * worth pinning: that a row says what it is and links to where it can be
 * fixed, that a dismissal is per failure and survives a reload, and that a
 * *new* failure on the same episode comes back — which is the one property the
 * whole `key` scheme exists for, since FR-A6 retries daily.
 */
describe('Home — my own failures', () => {
  const KEY_PREFIX = `arc:failure-dismissed:${String(TEST_USER.id)}:`

  afterEach(() => {
    vi.restoreAllMocks()
    window.localStorage.clear()
  })

  /** One `failures` row, as `/api/home` sends it. */
  function failure(overrides: Partial<FailureEntry> = {}): FailureEntry {
    return {
      key: 'episode:9301:unavailable:2026-09-14T09:00:00+00:00',
      kind: 'episode',
      anime: FRIEREN,
      reason: 'no release found; Arc retries daily',
      since: '2026-09-14T09:00:00Z',
      episode_id: 9301,
      episode_number: 14,
      state: 'unavailable',
      log_id: null,
      field: null,
      old_value: null,
      new_value: null,
      ...overrides,
    }
  }

  const MAL_FAILURE: FailureEntry = failure({
    key: 'mal:88',
    kind: 'mal',
    anime: APOTHECARY,
    reason: 'MAL said 500',
    since: '2026-09-14T10:00:00Z',
    episode_id: null,
    episode_number: null,
    state: null,
    log_id: 88,
    field: 'progress',
    old_value: 12,
    new_value: 13,
  })

  function withFailures(failures: FailureEntry[]): HomePage {
    return { ...EMPTY_HOME, failures }
  }

  function banner(): HTMLElement {
    return screen.getByRole('region', { name: 'Problems on your shows' })
  }

  it('says what stopped, and where it can be fixed', async () => {
    renderHome({
      'GET /api/home': {
        body: withFailures([
          failure(),
          failure({
            key: 'episode:9302:failed:2026-09-14T08:00:00+00:00',
            episode_id: 9302,
            episode_number: 15,
            state: 'failed',
            reason: 'ffmpeg exited 1',
            since: '2026-09-14T08:00:00Z',
          }),
          MAL_FAILURE,
        ]),
      },
    })

    const rows = within(
      await screen.findByRole('region', { name: 'Problems on your shows' }),
    ).getAllByRole('listitem')
    expect(rows).toHaveLength(3)

    // FR-A6's give-up and FR-P4's broken transcode are different failures with
    // different fixes, so they are different words.
    expect(within(rows[0] as HTMLElement).getByText('Download failed')).toBeInTheDocument()
    expect(rows[0]).toHaveTextContent('Frieren: Beyond Journey’s End · Episode 14')
    expect(rows[0]).toHaveTextContent('no release found; Arc retries daily')
    expect(within(rows[0] as HTMLElement).getByRole('link', { name: 'Show page' })).toHaveAttribute(
      'href',
      `/anime/${String(FRIEREN.id)}`,
    )

    expect(within(rows[1] as HTMLElement).getByText('Preparing failed')).toBeInTheDocument()
    expect(rows[1]).toHaveTextContent('Episode 15')

    // A MyAnimeList row names the field and the value, and points at the log
    // where FR-M5's revert lives.
    expect(
      within(rows[2] as HTMLElement).getByText('MyAnimeList update failed'),
    ).toBeInTheDocument()
    expect(rows[2]).toHaveTextContent('The Apothecary Diaries · progress 12 → 13')
    expect(within(rows[2] as HTMLElement).getByRole('link', { name: 'Sync log' })).toHaveAttribute(
      'href',
      '/mal',
    )
  })

  it('draws nothing at all when nothing is broken', async () => {
    renderHome({ 'GET /api/home': { body: EMPTY_HOME } })

    await screen.findByText(/Add a show from Browse/)
    expect(screen.queryByRole('region', { name: 'Problems on your shows' })).not.toBeInTheDocument()
  })

  it('still prunes the store when nothing is broken any more', async () => {
    // The week after: every failure is over, so the server reports none. The
    // keys put away while they were live must go with them, or a good week
    // is exactly when the store stops being pruned (orchestrator, 2026-09-18).
    window.localStorage.setItem(`${KEY_PREFIX}${failure().key}`, '1')
    window.localStorage.setItem(`${KEY_PREFIX}${MAL_FAILURE.key}`, '1')
    renderHome({ 'GET /api/home': { body: EMPTY_HOME } })

    await screen.findByText(/Add a show from Browse/)
    expect(screen.queryByRole('region', { name: 'Problems on your shows' })).not.toBeInTheDocument()
    expect(Object.keys(window.localStorage).filter((key) => key.startsWith(KEY_PREFIX))).toEqual([])
  })

  it('dismisses one row and leaves the others, per account and per browser', async () => {
    renderHome({ 'GET /api/home': { body: withFailures([failure(), MAL_FAILURE]) } })

    await screen.findByText('Download failed')
    await userEvent.click(
      screen.getByRole('button', {
        name: 'Dismiss Download failed: Frieren: Beyond Journey’s End · Episode 14',
      }),
    )

    expect(screen.queryByText('Download failed')).not.toBeInTheDocument()
    expect(screen.getByText('MyAnimeList update failed')).toBeInTheDocument()
    expect(window.localStorage.getItem(`${KEY_PREFIX}${failure().key}`)).toBe('1')
  })

  it('remembers the dismissal across a reload', async () => {
    window.localStorage.setItem(`${KEY_PREFIX}${failure().key}`, '1')
    renderHome({ 'GET /api/home': { body: withFailures([failure(), MAL_FAILURE]) } })

    await screen.findByText('MyAnimeList update failed')
    expect(screen.queryByText('Download failed')).not.toBeInTheDocument()
  })

  it('shows the episode again once it has failed again', async () => {
    // Yesterday's dismissal, and today's retry: FR-A6 looked again, failed
    // again, and the row carries a new `since` — so a new key, so a new row.
    window.localStorage.setItem(`${KEY_PREFIX}${failure().key}`, '1')
    const today = failure({
      key: 'episode:9301:unavailable:2026-09-15T09:00:00+00:00',
      since: '2026-09-15T09:00:00Z',
    })
    renderHome({ 'GET /api/home': { body: withFailures([today]) } })

    expect(await screen.findByText('Download failed')).toBeInTheDocument()
    // And yesterday's key is gone from the store: the list is pruned to what
    // the server still reports, so it cannot grow a key a day for ever.
    expect(window.localStorage.getItem(`${KEY_PREFIX}${failure().key}`)).toBeNull()
  })

  it('folds everything past the third row behind a count', async () => {
    const many = [1, 2, 3, 4, 5].map((number) =>
      failure({
        key: `episode:930${String(number)}:unavailable:2026-09-14T09:00:00+00:00`,
        episode_id: 9300 + number,
        episode_number: number,
      }),
    )
    renderHome({ 'GET /api/home': { body: withFailures(many) } })

    await screen.findAllByText('Download failed')
    expect(within(banner()).getAllByRole('listitem')).toHaveLength(3)

    await userEvent.click(screen.getByRole('button', { name: '+2 more' }))

    expect(within(banner()).getAllByRole('listitem')).toHaveLength(5)
    expect(screen.queryByRole('button', { name: '+2 more' })).not.toBeInTheDocument()
  })

  it('renders even where the browser refuses to say what it remembers', async () => {
    vi.spyOn(window.localStorage, 'key').mockImplementation(() => {
      throw new Error('access denied')
    })
    renderHome({ 'GET /api/home': { body: withFailures([failure()]) } })

    expect(await screen.findByText('Download failed')).toBeInTheDocument()
  })
})

/* --- M22: the next-episode hero, Arriving now, Airing this week -------- */

/** The hero's region, by its name. */
function nextHero(): HTMLElement {
  return screen.getByRole('region', { name: 'Your next episode' })
}

/** One started episode and two ready ones: three candidates for the hero. */
const THREE_TO_WATCH: HomePage = {
  ...EMPTY_HOME,
  continue_watching: [
    {
      ...CONTINUE_FRIEREN,
      episode: {
        ...CONTINUE_FRIEREN.episode,
        title: 'A Real Hero',
        rendition: {
          duration: 1436,
          width: 1920,
          height: 1080,
          subtitle_lang: 'en',
          audio_lang: 'ja',
        },
      },
    },
  ],
  ready_to_watch: [
    { anime: APOTHECARY, episode: readyEpisode({ id: 9302, number: 2, title: 'Chilling Rumour' }) },
    { anime: KAIJU, episode: readyEpisode({ id: 9303, number: 1, still_url: null }) },
  ],
}

describe('Home — the next-episode hero (M22)', () => {
  it('opens on the first episode to resume, with its chips, Play and Show page', async () => {
    renderHome({ 'GET /api/home': { body: THREE_TO_WATCH } })

    const hero = await screen.findByRole('region', { name: 'Your next episode' })
    expect(within(hero).getByRole('heading', { level: 1 })).toHaveTextContent(
      FRIEREN.title.preferred,
    )
    expect(within(hero).getByText('Pick up where you stopped')).toBeInTheDocument()
    expect(within(hero).getByText('A Real Hero')).toBeInTheDocument()
    // Score (AniList's 92 of 100), episode, length and state.
    expect(within(hero).getByRole('img', { name: 'Score 9.2' })).toBeInTheDocument()
    expect(within(hero).getByText('Episode 5')).toBeInTheDocument()
    expect(within(hero).getByText('24 min')).toBeInTheDocument()
    expect(within(hero).getByText('Ready in 1080p')).toBeInTheDocument()

    expect(within(hero).getByRole('link', { name: 'Resume episode 5' })).toHaveAttribute(
      'href',
      `/watch/${String(CONTINUE_FRIEREN.episode.id)}`,
    )
    expect(within(hero).getByRole('link', { name: 'Show page' })).toHaveAttribute(
      'href',
      `/anime/${String(FRIEREN.id)}`,
    )
    // The season recommendations are not the hero while there is something to watch.
    expect(screen.queryByRole('region', { name: 'Recommended this season' })).toBeNull()
  })

  it('lists every candidate in the strip and cross-fades to the one picked', async () => {
    renderHome({ 'GET /api/home': { body: THREE_TO_WATCH } })
    await screen.findByRole('region', { name: 'Your next episode' })
    await flushMotion()
    const user = userEvent.setup()

    const strip = within(nextHero()).getByRole('group', { name: 'Up next' })
    const thumbs = within(strip).getAllByRole('button')
    expect(thumbs.map((thumb) => thumb.getAttribute('aria-label'))).toEqual([
      `${FRIEREN.title.preferred}, episode 5`,
      `${APOTHECARY.title.preferred}, episode 2`,
      `${KAIJU.title.preferred}, episode 1`,
    ])
    expect(thumbs[0]).toHaveAttribute('aria-current', 'true')

    await user.click(thumbs[1] as HTMLElement)
    await flushMotion()

    // One title and one Play once the layers have crossed.
    const titles = within(nextHero()).getAllByRole('heading', { level: 1 })
    expect(titles).toHaveLength(1)
    expect(titles[0]).toHaveTextContent(APOTHECARY.title.preferred)
    expect(within(nextHero()).getByText('Next up for you')).toBeInTheDocument()
    expect(within(nextHero()).getByRole('link', { name: 'Play episode 2' })).toHaveAttribute(
      'href',
      '/watch/9302',
    )
    expect(within(nextHero()).queryByRole('link', { name: 'Resume episode 5' })).toBeNull()
    expect(thumbs[1]).toHaveAttribute('aria-current', 'true')
    expect(thumbs[0]).not.toHaveAttribute('aria-current')
  })

  it('switches from the keyboard: Tab reaches the strip, Enter and Space pick', async () => {
    renderHome({ 'GET /api/home': { body: THREE_TO_WATCH } })
    await screen.findByRole('region', { name: 'Your next episode' })
    await flushMotion()
    const user = userEvent.setup()

    const kaiju = within(nextHero()).getByRole('button', {
      name: `${KAIJU.title.preferred}, episode 1`,
    })
    // The strip is in the tab order, after the hero's two pills.
    for (let step = 0; step < 30 && document.activeElement !== kaiju; step += 1) {
      await user.tab()
    }
    expect(kaiju).toHaveFocus()

    await user.keyboard('{Enter}')
    await flushMotion()
    expect(within(nextHero()).getByRole('heading', { level: 1 })).toHaveTextContent(
      KAIJU.title.preferred,
    )

    const frieren = within(nextHero()).getByRole('button', {
      name: `${FRIEREN.title.preferred}, episode 5`,
    })
    frieren.focus()
    await user.keyboard(' ')
    await flushMotion()
    expect(within(nextHero()).getByRole('heading', { level: 1 })).toHaveTextContent(
      FRIEREN.title.preferred,
    )
  })

  it('never moves by itself', async () => {
    renderHome({ 'GET /api/home': { body: THREE_TO_WATCH } })
    await screen.findByRole('region', { name: 'Your next episode' })

    vi.useFakeTimers()
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000)
      })
      expect(within(nextHero()).getByRole('heading', { level: 1 })).toHaveTextContent(
        FRIEREN.title.preferred,
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it('draws no strip for a single candidate', async () => {
    renderHome({ 'GET /api/home': { body: HOME_PAGE_CONTINUE } })
    await screen.findByRole('region', { name: 'Your next episode' })
    expect(within(nextHero()).queryByRole('group', { name: 'Up next' })).toBeNull()
  })

  it('says a not-ready episode is fetched when you press play, and Play carries the demand', async () => {
    const gone = { ...CONTINUE_FRIEREN.episode, state: 'not_wanted' as const, rendition: null }
    renderHome({
      'GET /api/home': {
        body: { ...EMPTY_HOME, continue_watching: [{ ...CONTINUE_FRIEREN, episode: gone }] },
      },
    })
    const hero = await screen.findByRole('region', { name: 'Your next episode' })
    expect(within(hero).getByText('Fetched when you press play')).toBeInTheDocument()
  })

  it('moves the season recommendations to Picked for you, ahead of the run’s picks', async () => {
    renderHome({
      'GET /api/home': { body: HOME_PAGE_CONTINUE },
      'GET /api/schedule': { body: seasonSchedule(KAIJU) },
      'GET /api/recs': { body: recsWith(SEASON_PICK, OLD_PICK) },
      'GET /api/list': { body: MY_LIST },
    })

    await screen.findByRole('heading', { level: 2, name: 'Picked for you' })
    const picks = within(shelf('Picked for you'))
    const names = picks
      .getAllByRole('link')
      .filter((link) => link.getAttribute('href')?.startsWith('/anime/'))
      .map((link) => link.getAttribute('href'))
    // The two the season hero would have shown, then the run's out-of-season pick.
    expect(names).toEqual([
      `/anime/${String(SEASON_PICK.id)}`,
      `/anime/${String(KAIJU.id)}`,
      `/anime/${String(OLD_PICK.id)}`,
    ])
    expect(picks.getByRole('link', { name: 'Recommendations' })).toHaveAttribute('href', '/recs')
    expect(screen.queryByRole('region', { name: 'Recommended this season' })).toBeNull()
  })
})

/** One arriving row, as `/api/home` sends it. */
function arriving(overrides: Partial<ArrivingEntry> = {}): ArrivingEntry {
  return {
    anime: FRIEREN,
    episode: { id: 9601, number: 12, title: null },
    state: 'downloading',
    progress: 0.62,
    seeders: 12,
    demanded: false,
    kept: false,
    ...overrides,
  }
}

const ARRIVING_THREE: HomePage = {
  ...EMPTY_HOME,
  arriving: [
    arriving({ demanded: true }),
    arriving({
      anime: APOTHECARY,
      episode: { id: 9602, number: 4, title: null },
      state: 'preparing',
      progress: null,
      seeders: null,
      kept: true,
    }),
    arriving({
      anime: KAIJU,
      episode: { id: 9603, number: 2, title: null },
      state: 'searching',
      progress: null,
      seeders: null,
    }),
  ],
  demand: { open: 2, max: 3 },
  keep: { open: 1, max: 5 },
}

describe('Home — Arriving now (M22)', () => {
  function panel(): HTMLElement {
    return screen.getByRole('region', { name: 'Arriving now' })
  }

  /** The panel's row for a show, by the link that names it. */
  function row(title: string): HTMLElement {
    const link = within(panel()).getByRole('link', { name: new RegExp(title) })
    return link.closest('li') as HTMLElement
  }

  it('draws a downloading row with its share, seeders and a shimmering bar', async () => {
    renderHome({ 'GET /api/home': { body: ARRIVING_THREE } })
    await screen.findByRole('region', { name: 'Arriving now' })
    await flushMotion()

    const downloading = row('Frieren')
    expect(within(downloading).getByRole('link')).toHaveAttribute(
      'href',
      `/anime/${String(FRIEREN.id)}`,
    )
    expect(within(downloading).getByRole('link')).toHaveTextContent('Episode 12')
    expect(within(downloading).getByText('62% · 12 seeders')).toBeInTheDocument()
    const bar = within(downloading).getByRole('progressbar')
    expect(bar).toHaveAttribute('aria-valuenow', '62')
    expect(bar).toHaveAttribute('aria-valuetext', '62% · 12 seeders')
    expect(bar).toHaveAccessibleName(`${FRIEREN.title.preferred} · Episode 12`)
    expect(bar).toHaveAttribute('data-variant', 'arriving')
    expect(bar.querySelector('[data-shimmer]')).not.toBeNull()
    expect(within(downloading).getByText('On demand')).toBeInTheDocument()
    expect(within(downloading).queryByText('Kept')).toBeNull()
  })

  it('draws a preparing row as under way with no number, and a searching row with no bar', async () => {
    renderHome({ 'GET /api/home': { body: ARRIVING_THREE } })
    await screen.findByRole('region', { name: 'Arriving now' })

    const preparing = row('Apothecary')
    expect(within(preparing).getByText('Preparing')).toBeInTheDocument()
    const bar = within(preparing).getByRole('progressbar')
    expect(bar).not.toHaveAttribute('aria-valuenow')
    expect(bar.querySelector('[data-shimmer]')).not.toBeNull()
    expect(within(preparing).getByText('Kept')).toBeInTheDocument()
    expect(within(preparing).queryByText('On demand')).toBeNull()

    const searching = row('Kaiju')
    expect(within(searching).getByText('Searching')).toBeInTheDocument()
    expect(within(searching).queryByRole('progressbar')).toBeNull()
    expect(within(searching).queryByText('On demand')).toBeNull()
    expect(within(searching).queryByText('Kept')).toBeNull()

    // In the server's order: downloading, preparing, searching.
    expect(within(panel()).getAllByRole('listitem')).toEqual([row('Frieren'), preparing, searching])
  })

  it('says how far a preparing step has got when it reports a share', async () => {
    renderHome({
      'GET /api/home': {
        body: {
          ...EMPTY_HOME,
          arriving: [arriving({ state: 'preparing', progress: 0.4, seeders: null })],
        },
      },
    })
    await screen.findByRole('region', { name: 'Arriving now' })
    expect(within(panel()).getByText('Preparing · 40%')).toBeInTheDocument()
    expect(within(panel()).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40')
  })

  it('counts the open demands and keeps against their caps', async () => {
    renderHome({ 'GET /api/home': { body: ARRIVING_THREE } })
    await screen.findByRole('region', { name: 'Arriving now' })

    expect(within(panel()).getByText('2 of 3 on demand')).toBeInTheDocument()
    expect(within(panel()).getByText('1 of 5 kept')).toBeInTheDocument()
  })

  it('says a count with no cap plainly, and leaves out a count of nothing', async () => {
    renderHome({
      'GET /api/home': {
        body: { ...ARRIVING_THREE, demand: { open: 2, max: 0 }, keep: { open: 0, max: 5 } },
      },
    })
    await screen.findByRole('region', { name: 'Arriving now' })

    expect(within(panel()).getByText('2 on demand')).toBeInTheDocument()
    expect(within(panel()).queryByText(/kept$/)).toBeNull()
  })

  it('is absent when nothing is arriving', async () => {
    renderHome({ 'GET /api/home': { body: { ...HOME_PAGE_CONTINUE, arriving: [] } } })
    await screen.findByRole('heading', { level: 2, name: 'Continue watching' })
    expect(screen.queryByRole('region', { name: 'Arriving now' })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Arriving now' })).toBeNull()
  })

  it('is absent when the server does not send the field (before M22)', async () => {
    // HOME_PAGE_CONTINUE has no `arriving`, `demand` or `keep` at all.
    renderHome({ 'GET /api/home': { body: HOME_PAGE_CONTINUE } })
    await screen.findByRole('heading', { level: 2, name: 'Continue watching' })
    expect(screen.queryByRole('region', { name: 'Arriving now' })).toBeNull()
  })

  it('is a block of its own, so a page with only arrivals is not "empty"', async () => {
    renderHome({ 'GET /api/home': { body: ARRIVING_THREE } })
    await screen.findByRole('region', { name: 'Arriving now' })
    expect(screen.queryByText(/Add a show from Browse/)).toBeNull()
  })
})

describe('Home — Airing this week chips are availability only (decision 5)', () => {
  /** Tonight's Frieren slot, already aired (the server's `watched: false`). */
  const AIRED_TONIGHT = { watched: false, next_at: '2000-01-01T19:00:00Z' }

  /** Every word the Arriving now panel may say and this list must not. */
  const ACQUISITION = /Searching|Downloading|Preparing|seeder|\d+%|Not fetched|on demand|Kept/

  it('says Arriving, and nothing about how, for an episode on its way', async () => {
    renderHome({
      'GET /api/home': { body: { ...ARRIVING_THREE, arriving: [arriving({ demanded: true })] } },
      'GET /api/schedule': { body: weekSchedule(AIRED_TONIGHT) },
    })

    await screen.findByRole('heading', { level: 2, name: 'Airing this week' })
    const week = shelf('Airing this week')
    const tonight = within(week).getByRole('link', { name: /Frieren/ })
    expect(within(tonight).getByText('Arriving')).toBeInTheDocument()
    expect(tonight.textContent).not.toMatch(ACQUISITION)
    // The panel beside it is where the detail is.
    expect(within(panel()).getByText('62% · 12 seeders')).toBeInTheDocument()

    function panel(): HTMLElement {
      return screen.getByRole('region', { name: 'Arriving now' })
    }
  })

  it('says Ready for an aired episode Arc holds', async () => {
    renderHome({
      'GET /api/home': {
        body: {
          ...EMPTY_HOME,
          new_this_week: [{ anime: FRIEREN, episode: readyEpisode({ id: 9701, number: 12 }) }],
        },
      },
      'GET /api/schedule': { body: weekSchedule(AIRED_TONIGHT) },
    })

    await screen.findByRole('heading', { level: 2, name: 'Airing this week' })
    const tonight = within(shelf('Airing this week')).getByRole('link', { name: /Frieren/ })
    expect(within(tonight).getByText('Ready')).toBeInTheDocument()
    expect(tonight.textContent).not.toMatch(ACQUISITION)
  })

  it('says when an upcoming broadcast airs, in the viewer’s week', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: weekSchedule() },
    })

    await screen.findByRole('heading', { level: 2, name: 'Airing this week' })
    const week = within(shelf('Airing this week'))
    expect(week.getByText(`Airs ${WEEKDAY_CODES[TODAY] as string} 20:00`)).toBeInTheDocument()
    expect(
      week.getByText(`Airs ${WEEKDAY_CODES[(TODAY + 2) % 7] as string} 22:00`),
    ).toBeInTheDocument()
  })

  it('says nothing for an aired episode that is neither here nor on its way', async () => {
    renderHome({
      'GET /api/home': { body: EMPTY_HOME },
      'GET /api/schedule': { body: weekSchedule(AIRED_TONIGHT) },
    })

    await screen.findByRole('heading', { level: 2, name: 'Airing this week' })
    const tonight = within(shelf('Airing this week')).getByRole('link', { name: /Frieren/ })
    expect(tonight.textContent).not.toMatch(/Airs|Ready|Arriving|Watched/)
    expect(tonight.textContent).not.toMatch(ACQUISITION)
  })

  it('says Watched over everything else once the viewer has seen it', async () => {
    renderHome({
      'GET /api/home': {
        body: {
          ...EMPTY_HOME,
          new_this_week: [{ anime: FRIEREN, episode: readyEpisode({ id: 9701, number: 12 }) }],
        },
      },
      'GET /api/schedule': { body: weekSchedule({ watched: true }) },
    })

    await screen.findByRole('heading', { level: 2, name: 'Airing this week' })
    const tonight = within(shelf('Airing this week')).getByRole('link', { name: /Frieren/ })
    expect(within(tonight).getByText('Watched')).toBeInTheDocument()
    expect(within(tonight).queryByText('Ready')).toBeNull()
  })
})
