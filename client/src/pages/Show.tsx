import { useState, type MouseEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ErrorState } from '@/components/ErrorState'
import { OpenDemandLinks } from '@/components/OpenDemandLinks'
import { ListStatusControl } from '@/components/ListStatusControl'
import { OfflineButton, OfflineReason } from '@/components/OfflineButton'
import { EpisodeMoreMenu } from '@/components/ReleaseSheet'
import { TripControl, TripPanel } from '@/components/Trip'
import {
  Artwork,
  AspectProbe,
  Button,
  buttonClass,
  CARD_CLASS,
  Chip,
  cx,
  EmptyState,
  FIELD_ERROR_CLASS,
  FOCUS_RING,
  IconButton,
  inputClass,
  LABEL_CLASS,
  MAX_BANNER_ASPECT,
  PlayGlyph,
  PosterWash,
  ProgressBar,
  Shelf,
  SideCard,
  Skeleton,
  Stagger,
  useKnownAspect,
  type ChipTone,
} from '@/components/ui'
import {
  adminErrorMessage,
  formatGroups,
  overrideSummary,
  parseGroups,
  RESOLUTIONS,
  settingsFieldErrors,
  useRemoveOverride,
  useSaveOverride,
} from '@/lib/admin'
import {
  anilistUrl,
  backdropArt,
  BATCH_HINT,
  catalogErrorMessage,
  episodeProgressPercent,
  episodeProblem,
  episodeStateLabel,
  formatAirDate,
  heroArt,
  keyVisual,
  listErrorMessage,
  malUrl,
  searchSummary,
  useAnime,
  useSetPinned,
  useRetryTranscode,
  useRewatch,
  rewatchErrorMessage,
  useSetListEntry,
  type AnimeCredit,
  type AnimeDetail,
  type AnimeRelation,
  type CatalogSource,
  type DemandRefusalInfo,
  type EpisodeOut,
  type ListEntry,
} from '@/lib/anime'
import { isStatus, useMe } from '@/lib/auth'
import { useEntrance } from '@/lib/entrance'
import type { MalSync } from '@/lib/mal'
import {
  useMarkWatched,
  useUnmarkWatched,
  useWithdrawDemand,
  WATCHED_BY_PROGRESS_HINT,
  WITHDRAW_FAILED,
  type WatchState,
} from '@/lib/playback'
import { CHANGEABLE_STATES } from '@/lib/releases'
import { formatSize, SEASON_PACKS_PATH } from '@/lib/review'
import {
  KEPT_ELSEWHERE,
  PHASE_LABEL,
  tripCandidates,
  tripCodecsPlayable,
  tripPlace,
  useThisDevice,
  type TripEpisode,
} from '@/lib/trips'
import { canPlayTypeHere } from '@/offline/downloads'
import { canDownloadInApp } from '@/offline/opfs'
import { useDownload, useDownloads } from '@/offline/useDownloads'
import { usePendingWatched } from '@/offline/useOutbox'

/**
 * The show page (spec §5, §4.6 FR-W2, roadmap M3; restyled for M15, and for
 * M22 T8 to the approved mock, `notes/design/m22-mock/Show.dc.html`).
 *
 * The M22 grammar: a backdrop header — the show's wide art (or its poster,
 * washed, when the wide art cannot honestly fill it) behind a dark gradient,
 * the crisp poster beside a Sora title, the facts as chips and the actions as
 * pills with the one teal Play — then the episodes as rows on one surface
 * card (number, still with a progress line, title and sub-line, a state chip,
 * the row's controls), with side cards beside them on a wide screen and under
 * them on a phone. Nothing about what the page *does* moved — the same
 * queries, the same list mutations, the same per-episode controls and their
 * accessible names — only where the controls sit and what they look like.
 */

const SCORES = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]

/** Why a date carries "est." — the tooltip is the whole explanation (FR-C6). */
const ESTIMATED_HINT = 'Estimated from the broadcast slot'

const MAL_FALLBACK_NOTICE =
  'Catalogue data via MyAnimeList — AniList is unavailable. Air dates are estimated.'

const OFFLINE_FALLBACK_NOTICE =
  'Catalogue data from the weekly offline import — live sources are unavailable. Air dates unknown until a live source answers.'

/**
 * The caveat for a record no live catalogue has filled (FR-C6). Keyed by
 * source so it follows the server: the row stops carrying a notice the moment
 * AniList or MAL fills it, with nothing here to remember to clear.
 */
const FALLBACK_NOTICES: Partial<Record<CatalogSource, string>> = {
  mal: MAL_FALLBACK_NOTICE,
  offline: OFFLINE_FALLBACK_NOTICE,
}

/**
 * Why a related title is not a link: Arc has no row for it, so there is no
 * page to go to. Deliberately not a link to AniList or MAL either — the
 * external links row already covers this show, and a related title is not it.
 */
const UNLINKED_RELATION_HINT = 'Not in the catalogue yet'

const NO_EPISODES = 'No episodes known yet. Arc fills them in as the catalogue answers.'

/** What the primary action says when there is nothing playable to offer. */
const NOTHING_READY = 'Nothing ready yet'

const FRANCHISE_LEDE =
  'Prequels first, then this show, then what follows. Side stories sit outside the order.'

/**
 * A glass pill that happens to be a native `<select>`.
 *
 * The design draws the list status and the score as two 48px glass pills with
 * a chevron. They stay `<select>`s underneath — the control, its mutations and
 * its accessible name are exactly what they were before this pass, and a
 * hand-built menu would be a new keyboard implementation for no gain. The
 * `!` utilities win over the classes `ListStatusControl` sets on its own
 * element; the chevron is the wrapper's, since a native select cannot be given
 * one.
 */
const PILL_WRAP = cx(
  'relative inline-flex flex-col items-start',
  // The chevron: two borders of a small square, turned (M22 mock's ⌄).
  "after:pointer-events-none after:absolute after:top-6 after:right-[20px] after:h-[7px] after:w-[7px] after:-translate-y-[70%] after:rotate-45 after:border-r-2 after:border-b-2 after:border-current after:text-soft after:content-['']",
  '[&_option]:bg-surface [&_option]:text-text',
)

/**
 * The pill itself, for the one select this page owns outright: the glass
 * pill's fill and hairline without its blur (a select is drawn by the
 * browser, and the header's pills already carry the one blur they need).
 */
const PILL_SELECT = cx(
  'h-12 cursor-pointer appearance-none rounded-full border-[0.5px] border-hairline-strong',
  'bg-glass-raised pr-[46px] pl-[22px] text-[16px] font-semibold text-text',
  'disabled:cursor-not-allowed disabled:opacity-60',
  FOCUS_RING,
)

/** The same clothes, forced onto a select this page does not render itself. */
const PILL_WRAP_FORCED = cx(
  PILL_WRAP,
  '[&_select]:h-12! [&_select]:w-auto! [&_select]:cursor-pointer [&_select]:appearance-none',
  '[&_select]:rounded-full! [&_select]:border-[0.5px]! [&_select]:border-hairline-strong!',
  '[&_select]:bg-glass-raised! [&_select]:py-0! [&_select]:pr-[46px]! [&_select]:pl-[22px]!',
  '[&_select]:text-[16px]! [&_select]:font-semibold! [&_select]:text-text!',
  '[&_select]:outline-offset-2! [&_select]:outline-[var(--arc-focus)]!',
)

/** "RELEASING" → "Releasing"; AniList shouts its enums. */
function humanize(value: string): string {
  return value.charAt(0) + value.slice(1).toLowerCase().replace(/_/g, ' ')
}

/** Romaji / native, shown only when they add something to the preferred title. */
function altTitles(anime: AnimeDetail): string {
  const { preferred, romaji, native } = anime.title
  const alternatives = [romaji, native].filter(
    (value): value is string => value !== null && value !== '' && value !== preferred,
  )
  return [...new Set(alternatives)].join(' · ')
}

/**
 * The row's 16:9 frame, whichever of the three pictures it ends up holding.
 * It fills its holder (`data-episode-art`), which sets the width and lays the
 * progress line flush along its bottom edge.
 */
const ROW_ART = 'w-full'

/**
 * The picture beside one episode row, in the order it is worth showing:
 *
 * 1. the episode's own still, which is what the row is for;
 * 2. the show's TMDB backdrop, which is 16:9 and fills the frame as it is;
 * 3. otherwise the key visual, letterboxed in the frame at its own 2:3.
 *
 * Until 2026-09-17 there was no step 2 or 3: a row with no still drew the
 * stripe placeholder, and a line above the list ("No episode pictures for this
 * show") explained the ones that would stay that way. The argument was that
 * one banner cropped fourteen times reads as fourteen pictures of nothing —
 * which is true of a *banner*, and is why one is not offered here. It is not
 * true of a show's own artwork framed honestly, and the owner's case is what
 * settled it: One-Room TA is not in the TMDB id map at all, so no still can
 * ever come, and a fourteen-row column of stripes under a caption is a worse
 * page than the same column carrying the show it is about.
 *
 * `PosterWash` with `ground={null}` is the letterbox: the same component the
 * Home tiles use, minus the blurred wash they draw behind the poster. The wash
 * is what a shelf of eight tiles can afford and a list cannot — a long-runner's
 * page is fifty rows, and fifty 40 px blurs is a great deal of compositing for
 * a ground nobody looks at.
 */
function EpisodeArt({ anime, episode }: { anime: AnimeDetail; episode: EpisodeOut }) {
  const still = episode.still_url ?? null
  if (still !== null) {
    return <Artwork url={still} shape="still" radius="still" className={ROW_ART} />
  }

  const backdrop = backdropArt(anime)
  if (backdrop !== null) {
    return <Artwork url={backdrop} shape="still" radius="still" className={ROW_ART} />
  }

  return (
    <PosterWash
      poster={keyVisual(anime)}
      ground={null}
      shape="still"
      radius="still"
      padding="p-1.5"
      align="center"
      className={ROW_ART}
    />
  )
}

function watchedCount(episodes: EpisodeOut[]): number {
  return episodes.filter((episode) => episode.watched).length
}

/**
 * The number in "Watched 9 / 12" (FR-W5).
 *
 * The episodes' own flags rather than the list's number alone, so that an
 * episode watched in Arc above a progress the list has not caught up with —
 * a rewatch, an episode finished while MyAnimeList was unreachable — is
 * counted. Never *below* the list's progress: Arc has no episode rows for a
 * show the catalogue has not filled in yet, and a page that answered
 * "Watched 0 / 12" to a list saying 9 would be arguing with itself.
 */
function watchedThrough(anime: AnimeDetail, progress: number): number {
  return Math.max(progress, watchedCount(anime.episodes))
}

/**
 * "Madhouse · Fall 2023 · 28 episodes · 8 watched".
 *
 * Studio first, because the design treats it as the auteur credit. The
 * language clause the design shows ("subtitled, Japanese audio") is left off:
 * nothing in `/api/auth/me` exposes the server's language preference to the
 * client, and each episode's row already names what its own file actually is.
 */
function metaLine(anime: AnimeDetail): string {
  const parts: string[] = []
  if (anime.studio !== null) parts.push(anime.studio)
  if (anime.season_year !== null) {
    parts.push(
      anime.season === null
        ? String(anime.season_year)
        : `${humanize(anime.season)} ${String(anime.season_year)}`,
    )
  }
  if (anime.episode_count !== null) parts.push(`${String(anime.episode_count)} episodes`)
  const watched = watchedCount(anime.episodes)
  if (watched > 0) parts.push(`${String(watched)} watched`)
  return parts.join(' · ')
}

/**
 * The episode the primary action offers (M21): the first aired episode that
 * has not been watched — ready or not, since any aired episode plays on a
 * click (FR-A14) — else, with everything aired watched, the first ready one,
 * so a finished show still has something to play. Null when there is
 * neither, which is what turns the button into the disabled notice.
 *
 * "Watched" here is FR-W5's flag (in a rewatch pass, the pass's own, FR-W7),
 * which is the whole reason this reads right on an imported list: a viewer at
 * episode 9 on MyAnimeList is offered 10, not the first episode Arc happens
 * to hold a file for.
 */
function playableEpisode(episodes: EpisodeOut[]): EpisodeOut | null {
  const next = episodes.find((episode) => episode.aired && !episode.watched)
  if (next !== undefined) return next
  return episodes.find((episode) => episode.state === 'ready') ?? null
}

/** Episode states a press of play would still have to fetch (the server's own list). */
const NEEDS_FETCHING: ReadonlySet<string> = new Set([
  'not_wanted',
  'wanted',
  'searching',
  'unavailable',
  'failed',
])

/**
 * The refusal a press of play on this episode would get right now (FR-A14,
 * M21), read from the page's one `demand.refusal`: the cap applies to a row
 * not already demanded; paused and held only to a row that still has to be
 * fetched. Null when the press goes through to the player — whose own
 * demand's 409 is still the last word.
 */
function refusalFor(anime: AnimeDetail, episode: EpisodeOut): DemandRefusalInfo | null {
  const refusal = anime.demand?.refusal ?? null
  if (refusal === null) return null
  if (refusal.code === 'demand_cap') return episode.demanded === true ? null : refusal
  return NEEDS_FETCHING.has(episode.state) ? refusal : null
}

/**
 * The page's refusal, said in place of the navigation (FR-A14, M21): the
 * server's sentence and, for the cap, the open demands to go and finish or
 * withdraw.
 */
function RefusalToast({
  refusal,
  anime,
  className,
}: {
  refusal: DemandRefusalInfo
  anime: AnimeDetail
  className?: string
}) {
  return (
    <div role="alert" className={cx('text-[13px] text-error', className)}>
      <p>{refusal.message}</p>
      {refusal.code === 'demand_cap' ? (
        <OpenDemandLinks open={anime.demand?.open ?? []} className="mt-1" />
      ) : null}
    </div>
  )
}

/** Whether an upcoming episode lands today in the viewer's own zone (FR-C3). */
function airsToday(iso: string | null, tz?: string): boolean {
  if (iso === null || iso === '') return false
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return false
  const options: Intl.DateTimeFormatOptions = { year: 'numeric', month: '2-digit', day: '2-digit' }
  try {
    const format = new Intl.DateTimeFormat('en-CA', {
      ...options,
      ...(tz === undefined || tz === '' ? {} : { timeZone: tz }),
    })
    return format.format(at) === format.format(new Date())
  } catch {
    const format = new Intl.DateTimeFormat('en-CA', options)
    return format.format(at) === format.format(new Date())
  }
}

/**
 * Arc's own word for an episode it has not been asked to fetch is
 * "not wanted", which reads as a refusal rather than as the resting state it
 * is. The rest of the lifecycle (spec §6) keeps its label.
 */
function restingLabel(state: string): string {
  return state === 'not_wanted' ? 'Not fetched' : episodeStateLabel(state)
}

interface EpisodeState {
  label: string
  /**
   * The state chip's tone (M22): teal for an offer, amber for work in flight
   * and for tonight, quiet for a resting state, the error hue for a failure.
   * The words always say it too — no state is told by colour alone.
   */
  tone: ChipTone
  /** 0–100 while a transfer or a transcode is running; null otherwise (FR-A7). */
  percent: number | null
  /** What the percentage is measuring, for a screen reader with no badge to read. */
  progressLabel: string
}

/**
 * The one line in the state column, and the colour it is said in. The design
 * names six of them; the rest of Arc's lifecycle (spec §6) falls through to
 * its own label in the muted tone, which is what "a resting state is never
 * error-coloured" means in practice.
 *
 * **It no longer says "Watched"** (FR-W5, owner 2026-09-13). The control at the
 * end of the row is the watched indicator now, so this column says what Arc has
 * done about the *file* — Ready to play, Not fetched, Searching — which is a
 * second fact rather than the same one twice. Work in flight still outranks
 * everything, as it always did.
 */
function episodeState(episode: EpisodeOut, tz?: string): EpisodeState {
  const quiet = { tone: 'soon' as ChipTone, percent: null, progressLabel: '' }

  if (episode.state === 'failed' || episode.state === 'unavailable') {
    return {
      label: episodeStateLabel(episode.state),
      tone: 'failed',
      percent: null,
      progressLabel: '',
    }
  }
  // Work in flight outranks everything else the row could say: it is the only
  // part of the line that is still changing.
  const percent = episodeProgressPercent(episode)
  if (percent !== null) {
    return {
      label: `${episodeStateLabel(episode.state)} ${String(percent)}%`,
      tone: 'arriving',
      percent,
      progressLabel: episode.state === 'preparing' ? 'Preparing' : 'Acquisition progress',
    }
  }
  if (!episode.aired) {
    return airsToday(episode.air_at, tz)
      ? { label: 'Airs tonight', tone: 'airing', percent: null, progressLabel: '' }
      : { label: 'Not yet aired', ...quiet }
  }
  if (episode.state === 'ready') {
    // Teal only while it is an offer. On a watched row the file being here
    // is a fact, not an invitation, and the control beside it already says the
    // viewer has seen it.
    return {
      label: 'Ready to play',
      tone: episode.watched ? 'watched' : 'ready',
      percent: null,
      progressLabel: '',
    }
  }
  // "Searching · 6 forms, 0 results · next try 23:26" (FR-A7, 2026-09-14).
  // A row that says only "Searching" for six hours says nothing; this is what
  // Arc has actually been doing, and it is the difference between a query that
  // matches nothing and a filter that keeps nothing.
  const summary = searchSummary(episode, tz)
  if (summary !== null) {
    return { label: `${restingLabel(episode.state)} · ${summary}`, ...quiet }
  }
  return { label: restingLabel(episode.state), ...quiet }
}

/** What the row says about an episode nobody streams (FR-A12, M19). */
const NOT_FOR_STREAMING = 'Not prepared for streaming'
const NOT_FOR_STREAMING_HINT =
  'Arc is making a small copy of this episode for somebody’s trip. It is prepared for streaming once somebody’s next episodes include it.'

/**
 * The state column for an episode that is not ready and that a trip holds
 * (M19): the viewer's own trip episode says where the trip has it; somebody
 * else's trip-only episode says it will not stream. Null for every other
 * episode, which {@link episodeState} describes as before.
 */
function tripEpisodeState(
  episode: EpisodeOut,
  trip: TripEpisode | undefined,
  onDevice: boolean,
  elsewhere = false,
): EpisodeState | null {
  if (episode.state === 'ready') return null
  if (trip !== undefined) {
    if (onDevice)
      return { label: 'On this device', tone: 'on-device', percent: null, progressLabel: '' }
    // A trip another device keeps (owner, 2026-10-30): nothing of it comes here.
    if (elsewhere)
      return { label: `Trip · ${KEPT_ELSEWHERE}`, tone: 'soon', percent: null, progressLabel: '' }
    const moving = trip.phase === 'downloading' || trip.phase === 'preparing'
    const percent =
      moving && trip.progress !== null
        ? Math.max(0, Math.min(100, Math.floor(trip.progress * 100)))
        : null
    return {
      label: `Trip · ${PHASE_LABEL[trip.phase]}${percent === null ? '' : ` ${String(percent)}%`}`,
      tone:
        trip.phase === 'available'
          ? 'ready'
          : trip.phase === 'unavailable'
            ? 'failed'
            : moving
              ? 'arriving'
              : 'soon',
      percent,
      progressLabel: 'Trip progress',
    }
  }
  if (episode.trip_only === true) {
    return { label: NOT_FOR_STREAMING, tone: 'soon', percent: null, progressLabel: '' }
  }
  return null
}

/**
 * "Fri, 30 Aug 2023 · 24 min · 1080p · SubsPlease" — when it aired, how long
 * it runs, and which release Arc actually has. The fansub group is part of the
 * information, not noise (FR-A3, FR-P4); anything the catalogue or the parser
 * did not fill is dropped rather than shown empty.
 *
 * An episode served out of a season pack adds `from a batch` (FR-A11), because
 * the group and the resolution in front of it are the *pack's* and the
 * percentage on the row is this one file's: without the phrase, "[Judas] ·
 * 1080p" on episode 7 reads as a release of episode 7, and a bar that sits at
 * 4 % while the torrent says 93 % reads as broken.
 */
function episodeMeta(episode: EpisodeOut, tz?: string): string {
  const parts = [formatAirDate(episode.air_at, tz)]
  const { rendition, release } = episode
  if (rendition !== null && rendition.duration > 0) {
    parts.push(`${String(Math.round(rendition.duration / 60))} min`)
  }
  const resolution =
    rendition !== null && rendition.height > 0
      ? `${String(rendition.height)}p`
      : release?.resolution
  if (resolution !== null && resolution !== undefined && resolution !== '') parts.push(resolution)
  if (release !== null && release.group !== null && release.group !== '') parts.push(release.group)
  if (release?.batch === true) parts.push(BATCH_HINT)
  return parts.join(' · ')
}

/**
 * Out to whichever catalogues know this show. Arc's own id is internal
 * (FR-C6), so these are the only links a person can share or cross-check with;
 * a source that has not filled the record yet simply has no link.
 */
function ExternalLinks({ anime }: { anime: AnimeDetail }) {
  const links: { label: string; href: string }[] = []
  if (anime.anilist_id !== null)
    links.push({ label: 'AniList', href: anilistUrl(anime.anilist_id) })
  if (anime.mal_id !== null) links.push({ label: 'MAL', href: malUrl(anime.mal_id) })
  if (links.length === 0) return null

  return (
    <p className="mt-2.5 flex flex-wrap gap-x-4 text-[13px] text-[var(--arc-text-muted)]">
      {links.map(({ label, href }) => (
        <a
          key={label}
          href={href}
          target="_blank"
          rel="noreferrer"
          className={cx(
            'underline-offset-4 hover:text-[var(--arc-text)] hover:underline',
            FOCUS_RING,
          )}
        >
          {label}
        </a>
      ))}
    </p>
  )
}

function ScoreControl({ animeId, score }: { animeId: number; score: number | null }) {
  const setEntry = useSetListEntry()

  return (
    <div className={PILL_WRAP}>
      <select
        aria-label="Score"
        value={score === null ? '' : String(score)}
        disabled={setEntry.isPending}
        onChange={(event) => {
          const raw = event.target.value
          setEntry.mutate({ animeId, score: raw === '' ? null : Number(raw) })
        }}
        className={PILL_SELECT}
      >
        <option value="">Not rated</option>
        {SCORES.map((value) => (
          <option key={value} value={value}>
            {`Rated ${String(value)}`}
          </option>
        ))}
      </select>
      {setEntry.isError ? (
        <p role="alert" className="mt-1.5 text-[13px] text-[var(--arc-error)]">
          {listErrorMessage(setEntry.error)}
        </p>
      ) : null}
    </div>
  )
}

/**
 * The tick on the pressed button. A text glyph, like the chevron on the pills
 * and the ⓘ on an episode row: this design ships no icon set, and a character
 * inherits `currentColor` and the line box for free.
 */
function CheckGlyph() {
  return (
    <span aria-hidden="true" className="text-[13px] leading-none">
      ✓
    </span>
  )
}

/**
 * "Imported from MyAnimeList" (spec §4.2 FR-A9).
 *
 * A MyAnimeList import is a baseline, not a request: the owner's brought 414
 * wants into being in one afternoon, most of them shows planned years ago
 * whose releases have no seeders left. So an imported entry fetches nothing
 * until its owner touches the show *here* — and the one thing this note has to
 * do is say so, because "Watching" with no episodes arriving is otherwise
 * indistinguishable from Arc being broken.
 *
 * The button PUTs the status the entry already has, which is exactly what the
 * server reads as the touch. Nothing about the list changes, so nothing is
 * written to MyAnimeList either (the PUT queues no write for a field it did
 * not move). The note disappears on the refetch, because `dormant` is derived
 * from the stamp the PUT just wrote.
 *
 * A show that is currently *airing* is never dormant, so this never appears on
 * one — which is the point of the exception: weekly use keeps working on an
 * imported list without anybody pressing anything.
 */
const DORMANT_NOTE =
  'Imported from MyAnimeList — Arc fetches episodes once you touch the show here.'
const DORMANT_ACTION = 'Fetch this show'
const DORMANT_WORKING = 'Waking it up…'

function DormantNote({ anime }: { anime: AnimeDetail }) {
  const set = useSetListEntry()
  const entry = anime.list_entry

  if (entry === null || entry === undefined || entry.dormant !== true) return null

  return (
    <div className="mt-3 flex flex-col items-start gap-2">
      <p className="max-w-[74ch] text-[14px] leading-[1.55] text-[var(--arc-text-muted)]">
        {DORMANT_NOTE}
      </p>
      <Button
        variant="secondary"
        disabled={set.isPending}
        onClick={() => {
          set.mutate({ animeId: anime.id, status: entry.status })
        }}
      >
        {set.isPending ? DORMANT_WORKING : DORMANT_ACTION}
      </Button>
      {set.error === null ? null : (
        <p role="alert" className="text-[13px] text-[var(--arc-error)]">
          {listErrorMessage(set.error)}
        </p>
      )}
    </div>
  )
}

/**
 * "Waiting for a slot" (spec §4.2 FR-A10).
 *
 * Each user fetches at most K shows at once, because one disk and a handful of
 * download slots cannot answer forty shows asking for their next two episodes
 * on the same afternoon. The shows over the cap are the ones this note is for:
 * they are on the list, they are activated, Arc has agreed to fetch them, and
 * nothing is happening — which without a line of explanation is
 * indistinguishable from Arc being broken, exactly as an untouched import was.
 *
 * So the note says all three things a person needs: that the show is waiting,
 * how full the cap is (the two numbers come with the entry, because the admin
 * status endpoint needs a role a waiting user may not have), and that nobody
 * has to do anything — the next show to finish is what starts this one. There
 * is deliberately **no button**: unlike a dormant entry, there is nothing the
 * viewer could press that would be honest, and "start this one anyway" is the
 * rule being asked to stop existing.
 *
 * Except that "when one of them finishes" is a *promise*, and there are two
 * states in which Arc cannot keep it: acquisition paused by an admin, and
 * acquisition holding itself below the free-space floor (FR-T6). Nothing
 * finishing starts anything then, because the reconciler is either not running
 * or not starting searches — so the server says which of the three it is
 * (`waiting_reason`) and the sentence changes rather than lying politely.
 */
const WAITING_SENTENCES: Record<'paused' | 'held', string> = {
  paused: 'Waiting — acquisition is paused on this server, so nothing new is being fetched.',
  held:
    'Waiting — acquisition is holding: the server is low on free space. ' +
    'It starts again on its own once room is freed.',
}

function waitingNote(entry: ListEntry): string {
  const reason = entry.waiting_reason
  if (reason === 'paused' || reason === 'held') return WAITING_SENTENCES[reason]
  return (
    `Waiting for a slot — ${String(entry.fetching_count ?? 0)} of your ` +
    `${String(entry.slot_cap ?? 0)} shows are fetching. ` +
    'Arc starts this one when one of them finishes.'
  )
}

function WaitingNote({ anime }: { anime: AnimeDetail }) {
  const entry = anime.list_entry

  if (entry === null || entry === undefined || entry.waiting !== true) return null

  return (
    <p className="mt-3 max-w-[74ch] text-[14px] leading-[1.55] text-[var(--arc-text-muted)]">
      {waitingNote(entry)}
    </p>
  )
}

/**
 * Where this show stands with MyAnimeList (spec §4.7 FR-M6). It sits beside
 * the controls that cause the writes, because that is where the question comes
 * up — "did that stick?" — and it says nothing at all when there is no link,
 * so an unlinked account never carries a badge it cannot act on.
 *
 * A failure is the only one that is a problem, so it is the only one that
 * names the error and offers the sync log, where the write can be retried or
 * put back.
 */
function MalSyncIndicator({ sync }: { sync: MalSync | null | undefined }) {
  // `null` as well as `undefined`: a list PUT answers `mal_sync: null` (only
  // the show page computes it), and that answer is patched into this page's
  // cache before the refetch lands. Reading `.state` off it crashed the page
  // on production (owner, 2026-09-13).
  if (sync === undefined || sync === null || sync.state === 'unlinked') return null

  if (sync.state === 'failed') {
    const reason = sync.error === null || sync.error === '' ? null : sync.error

    return (
      <p role="alert" className="text-[14px] text-[var(--arc-error)]">
        {reason === null ? 'MAL: failed' : `MAL: failed — ${reason}`}{' '}
        <Link to="/mal" className="underline underline-offset-4">
          Sync log
        </Link>
      </p>
    )
  }

  return (
    <p
      className="text-[14px] text-[var(--arc-text-muted)]"
      title={sync.last_write_at === null ? undefined : `Last write ${sync.last_write_at}`}
    >
      {sync.state === 'pending' ? 'MAL: pending' : 'MAL: synced'}
    </p>
  )
}

/** Why a transcode retry did not get as far as being queued. */
const RETRY_FAILED = 'Could not queue a retry.'

/** Why a manual watched write did not stick (FR-W3). */
const WATCHED_FAILED = 'Could not save that.'

/**
 * Why an episode is not coming (FR-A6) or why its transcode broke (FR-P4).
 * "Unavailable" or "Failed" on its own invites the question, so the marker
 * answers it on hover and says the whole thing to a screen reader, which
 * cannot hover.
 */
function ProblemHint({ label, reason }: { label: string; reason: string }) {
  return (
    <span
      role="img"
      title={reason}
      aria-label={`${label}: ${reason}`}
      className="cursor-help text-[13px] leading-none"
    >
      ⓘ
    </span>
  )
}

/**
 * Send a failed episode back to the transcoder (FR-P4). Admin-only, so the
 * button is rendered only for one — a viewer who cannot retry is better off
 * not seeing an action that would 403.
 */
function RetryTranscode({ animeId, episodeId }: { animeId: number; episodeId: number }) {
  const retry = useRetryTranscode()

  return (
    <>
      <button
        type="button"
        disabled={retry.isPending}
        onClick={() => {
          retry.mutate({ animeId, episodeId })
        }}
        className={buttonClass('chip', 'text-[13px]', { size: 'sm' })}
      >
        Retry
      </button>
      {retry.isError ? (
        <span role="alert" className="text-[13px] text-error">
          {RETRY_FAILED}
        </span>
      ) : null}
    </>
  )
}

/** What the row's watched control says in each of its three states (FR-W5). */
const WATCHED = 'Watched'
const UNWATCH = 'Unwatch'
const MARK_WATCHED = 'Mark watched'
/** A mark or un-mark made offline, kept on this device until it syncs (FR-S8). */
const PENDING_SYNC = 'Saved on this device; syncs when Arc is reachable again'

/**
 * Marking an episode watched by hand (FR-W3), and taking the mark off again.
 *
 * Offered for anything that has aired, whatever state Arc has the file in: the
 * whole point of the manual mark is the episode watched somewhere else, which
 * is exactly the case where Arc has no file. Unaired episodes get nothing,
 * since there is nothing yet to have watched.
 *
 * **One control, three states** (FR-W5, owner 2026-09-13), built like the
 * "Keep files" toggle: unwatched it offers "Mark watched"; watched it *is* the
 * row's watched indicator — a pressed pill reading "✓ Watched" — and, where
 * there is a mark to take back, hovering or focusing it offers "Unwatch"
 * instead, from `group-hover` markup rather than from React state.
 *
 * The third state is an episode *under* the latest watched one. The un-mark
 * moves the list by one episode from the top (FR-S4, revised 2026-09-13), so
 * taking back episode 4 of a list that says 9 is not something the viewer can
 * ask for — it would have to claim something about 5…9 that nobody said. That
 * pill is the same pill and is not a control: `aria-disabled`, no hover swap,
 * and the tooltip says where the undo actually is. The server decides which
 * of the three this is, in `watched_source`; `arc` means "actionable", so the
 * client asks one question and not two.
 *
 * Because the pill carries the word, the row's state column does not: see
 * :func:`episodeState`.
 */
function WatchedControl({ animeId, episode }: { animeId: number; episode: EpisodeOut }) {
  const mark = useMarkWatched()
  const unmark = useUnmarkWatched()
  const pending = mark.isPending || unmark.isPending
  const failed = mark.isError || unmark.isError
  // The state a queued offline mark / un-mark will set, if there is one.
  const queued = usePendingWatched().get(episode.id)

  if (!episode.watched && !episode.aired && queued === undefined) return null

  // Waiting to sync: show the state the viewer asked for, quietly, and do not
  // invite a second press that would only queue the opposite.
  if (queued !== undefined) {
    return (
      <Button
        variant="chip"
        pressed={queued}
        aria-disabled
        title={PENDING_SYNC}
        className="px-4 text-[13px] opacity-70"
      >
        {queued ? <CheckGlyph /> : null}
        {queued ? WATCHED : 'Unwatched'}
        <span className="text-[var(--arc-text-muted)]">· pending sync</span>
      </Button>
    )
  }

  // A payload with no `watched_source` at all predates FR-W5, and back then
  // `watched` could only have been a completion row — so the absent value
  // reads as `arc` and keeps its undo, rather than silently losing it.
  if (episode.watched && episode.watched_source === 'progress') {
    return (
      <Button
        variant="chip"
        pressed
        aria-disabled
        title={WATCHED_BY_PROGRESS_HINT}
        className="px-4 text-[13px]"
      >
        <CheckGlyph />
        {WATCHED}
      </Button>
    )
  }

  return (
    <span className="flex flex-col items-end gap-1.5">
      <Button
        variant="chip"
        pressed={episode.watched}
        disabled={pending}
        aria-label={episode.watched ? UNWATCH : undefined}
        title={episode.watched ? UNWATCH : undefined}
        className={cx('px-4 text-[13px]', episode.watched && 'group')}
        onClick={() => {
          const input = { episodeId: episode.id, animeId }
          if (episode.watched) unmark.mutate(input)
          else mark.mutate(input)
        }}
      >
        {episode.watched ? (
          <>
            <span className="inline-flex items-center gap-[8px] group-hover:hidden group-focus-visible:hidden">
              <CheckGlyph />
              {WATCHED}
            </span>
            <span className="hidden group-hover:inline group-focus-visible:inline">{UNWATCH}</span>
          </>
        ) : (
          MARK_WATCHED
        )}
      </Button>
      {failed ? (
        <span role="alert" className="text-[13px] text-[var(--arc-error)]">
          {WATCHED_FAILED}
        </span>
      ) : null}
    </span>
  )
}

/** The words of the few-seeders line (FR-A16). */
const FEW_SEEDERS_PIN = 'Pin'
const FEW_SEEDERS_PINNING = 'Pinning…'
const FEW_SEEDERS_HINT =
  'Few people are sharing this release. Arc deletes watched episodes after a few hours; ' +
  'pinning the show keeps its files so it need not be fetched again.'
const FEW_SEEDERS_FAILED = 'Could not pin the show. Try again.'

function fewSeedersLabel(seeders: number | null): string {
  return seeders === null ? 'Few seeders' : `Few seeders (${String(seeders)})`
}

/**
 * "Few seeders (2) — pin this show to keep it" (spec FR-A16, M20).
 *
 * Under the episode's meta line when its live torrent has fewer seeders than
 * the admin's threshold. The Pin action is the hero's "Keep files" (FR-T8)
 * through the same mutation, so both controls agree the moment either is
 * pressed. Once the show is pinned — or before `me` has loaded — the line
 * keeps the count and drops the suggestion. Raised over the
 * row's link overlay so the button is reachable.
 */
function FewSeeders({
  anime,
  episodeId,
  seeders,
  canPin,
}: {
  anime: AnimeDetail
  episodeId: number
  seeders: number | null
  canPin: boolean
}) {
  const setPinned = useSetPinned(anime.id)
  const offer = canPin && anime.pinned !== true
  const label = fewSeedersLabel(seeders)
  const hintId = `few-seeders-hint-${String(episodeId)}`

  return (
    <p
      className="relative z-10 mt-1 flex flex-wrap items-center gap-x-1.5 text-[13px] text-[var(--arc-warn)]"
      title={FEW_SEEDERS_HINT}
    >
      <span>{offer ? `${label} — pin this show to keep it` : label}</span>
      {/* The hover hint, for screen readers and touch, which never see `title`. */}
      <span id={hintId} className="sr-only">
        {FEW_SEEDERS_HINT}
      </span>
      {offer ? (
        <button
          type="button"
          disabled={setPinned.isPending}
          aria-busy={setPinned.isPending}
          aria-label="Pin this show"
          aria-describedby={hintId}
          onClick={() => {
            setPinned.mutate(true)
          }}
          className={cx(
            'font-medium text-[var(--arc-text)] underline underline-offset-4 disabled:opacity-60',
            FOCUS_RING,
          )}
        >
          {setPinned.isPending ? FEW_SEEDERS_PINNING : FEW_SEEDERS_PIN}
        </button>
      ) : null}
      {setPinned.isError ? (
        <span role="alert" className="text-[var(--arc-error)]">
          {FEW_SEEDERS_FAILED}
        </span>
      ) : null}
    </p>
  )
}

/** The hover hint on a not-ready episode's Play (FR-A14, M21). */
const PLAY_ON_DEMAND_HINT =
  'Arc fetches it now; it plays as it downloads, or when the file is complete for a season pack.'

/** An episode the viewer pressed play on and has not finished (FR-A14, M21). */
const FETCHING_ON_REQUEST = 'Fetching on request'
/** The same, once it is ready: nothing is being fetched, but it still holds a place. */
const REQUESTED = 'Requested'

/**
 * "Fetching on request" (or "Requested" on a ready row): the demand's state
 * chip (owner decision 2, 2026-11-03; M22 puts it in an amber-outlined chip).
 * A demand stays open until the episode is finished or goes stale, ready or
 * not, and counts toward the cap all that time, so every demanded row carries
 * it, and the row's ✕ ({@link WithdrawDemand}) beside the other controls.
 */
function DemandedChip({ episode }: { episode: EpisodeOut }) {
  return <Chip tone="demand">{episode.state === 'ready' ? REQUESTED : FETCHING_ON_REQUEST}</Chip>
}

/** The ✕ glyph, drawn so it inherits `currentColor`. */
function CloseGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="h-3.5 w-3.5 fill-none stroke-current">
      <path d="M6 6l12 12M18 6 6 18" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  )
}

/**
 * The demanded row's ✕: withdraws the demand (`DELETE
 * /api/episodes/{id}/demand`) and the page refetches, so the row and the
 * cap's count follow the server.
 */
function WithdrawDemand({ animeId, episode }: { animeId: number; episode: EpisodeOut }) {
  const withdraw = useWithdrawDemand()
  return (
    <span className="flex flex-col items-end gap-1">
      <IconButton
        variant="ghost"
        icon={<CloseGlyph />}
        disabled={withdraw.isPending}
        label={`Withdraw the request for episode ${String(episode.number)}`}
        title="Withdraw the request"
        className="border-[0.5px] border-hairline-strong"
        onClick={() => {
          withdraw.mutate({ episodeId: episode.id, animeId })
        }}
      />
      {withdraw.isError ? (
        <span role="alert" className="text-[13px] text-error">
          {WITHDRAW_FAILED}
        </span>
      ) : null}
    </span>
  )
}

/**
 * The row's Play: teal on the episode the header offers, the toolbar pill
 * everywhere else — not the glass one, whose blur would be one per row.
 */
function rowPlayVariant(primary: boolean): 'primary' | 'chip' {
  return primary ? 'primary' : 'chip'
}

/**
 * The look of the row's Play pill on a row that plays: not a control of its
 * own (the whole row is the link, through the title's overlay), so it is
 * hidden from assistive tech and lets a press fall through to that overlay.
 */
function PlayPillLook({ primary }: { primary: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-play-pill=""
      className={buttonClass(rowPlayVariant(primary), 'pointer-events-none text-[14px]', {
        size: 'md',
      })}
    >
      <PlayGlyph />
      Play
    </span>
  )
}

/**
 * One episode (spec §6), as a row of the episode card (M22 T8).
 *
 * Every aired episode is a target (M21, FR-A14): a ready one plays, and one
 * that is not ready yet (`fetchable`) opens the player with the demand flag
 * and has a Play pill — the player asks the server for it and waits. An
 * un-aired row is inert. When the page's `demand.refusal` applies to the row
 * (the cap, acquisition paused, storage held), a press says the server's
 * sentence in the row and does not navigate.
 *
 * The whole row is the target when the episode is playable — an overlay on the
 * title link rather than a row-wide `<Link>`, because the row also holds
 * buttons and an anchor may not contain one. A row with nothing to play is not
 * a control at all: no hover light, no focus stop, nothing to click.
 *
 * The row is its own stacking context (`z-0`), so the hover light can sit
 * under its words, and it rises above the rows after it while one of its
 * menus is open, so the menu is never drawn under them.
 */
function EpisodeRow({
  anime,
  episode,
  isAdmin,
  canDownload,
  timezone,
  trip,
  primary = false,
  grow = true,
}: {
  anime: AnimeDetail
  episode: EpisodeOut
  isAdmin: boolean
  canDownload: boolean
  timezone?: string
  /**
   * The viewer's trip holds this episode (M19): its id, the episode's phase,
   * and whether another device keeps the trip (`elsewhere`) or this device has
   * not been checked yet (`neutral`) — owner, 2026-10-30: either way the row
   * offers nothing to keep.
   */
  trip?: { id: number; episode: TripEpisode; elsewhere?: boolean; neutral?: boolean }
  /** The episode the header's Play offers: its row's Play is the teal one too. */
  primary?: boolean
  /** Whether the row's progress line grows in (`useEntrance`). */
  grow?: boolean
}) {
  const record = useDownload(episode.id)
  const onDevice = canDownload && record?.state === 'downloaded'
  // A trip-only episode is never ready, but the copy on this device plays (FR-S9).
  const playable = episode.state === 'ready' || onDevice
  // Play on demand (FR-A14, M21): any aired episode that is not ready yet. The
  // player asks the server for it and waits with "Searching" / "Downloading".
  const fetchable = !playable && episode.aired && episode.fetchable === true
  const watchState: WatchState | undefined = fetchable ? { demand: true } : undefined
  const refusal = fetchable ? refusalFor(anime, episode) : null
  const [refused, setRefused] = useState<DemandRefusalInfo | null>(null)
  /** A press the page already knows would be refused: say so, stay here. */
  const guard = (event: MouseEvent) => {
    if (refusal === null) return
    event.preventDefault()
    setRefused(refusal)
  }
  const number = String(episode.number)
  const title = episode.title ?? `Episode ${number}`
  const state =
    tripEpisodeState(episode, trip?.episode, onDevice, trip?.elsewhere === true) ??
    episodeState(episode, timezone)
  const problem = episodeProblem(episode)
  const live = playable || fetchable
  // The number has its own column, so the title says it only to a screen
  // reader — the link's name stays "1. The Journey's End".
  // (The space sits outside the hidden span: a name is computed from each
  // child's own trimmed text, so inside it the space would be lost.)
  const titleText = (
    <>
      <span className="sr-only">{`${number}.`}</span> {title}
    </>
  )

  return (
    <div
      data-episode-row={episode.number}
      className={cx(
        // Phone: number, still and words on the first line, the controls on a
        // line of their own under them; from `sm` up, one line.
        'relative z-0 flex min-h-[76px] flex-wrap items-center gap-x-3 gap-y-2.5 px-3.5 py-3 has-[[data-offline-menu]]:z-30 sm:flex-nowrap sm:gap-x-4 sm:px-5',
        live &&
          "before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:bg-white before:opacity-0 before:transition-opacity before:duration-200 before:content-[''] hover:before:opacity-[0.04]",
      )}
    >
      <span
        aria-hidden="true"
        className={cx(
          'w-6 shrink-0 font-display text-[16px] font-semibold tabular-nums sm:w-8 sm:text-[18px]',
          episode.aired ? 'text-text' : 'text-muted',
        )}
      >
        {number.padStart(2, '0')}
      </span>

      <div
        data-episode-art=""
        className="relative w-[88px] shrink-0 overflow-hidden rounded-still sm:w-[112px]"
      >
        <EpisodeArt anime={anime} episode={episode} />
        {state.percent !== null ? (
          <ProgressBar
            value={state.percent / 100}
            label={state.progressLabel}
            valueText={`${String(state.percent)}%`}
            variant="arriving"
            tone="amber"
            grow={grow}
            className="absolute inset-x-0 bottom-0"
          />
        ) : episode.watched ? (
          // Seen: the still's line is full. Decorative — the Watched pill says it.
          <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-1 bg-accent" />
        ) : null}
      </div>

      <div className="min-w-0 flex-1">
        <p
          data-episode-title=""
          className={cx(
            'truncate text-[15px] font-semibold sm:text-[16px]',
            episode.aired ? 'text-text' : 'text-soft',
          )}
        >
          {live ? (
            <Link
              to={`/watch/${String(episode.id)}`}
              state={watchState}
              onClick={guard}
              className={cx('after:absolute after:inset-0', FOCUS_RING)}
            >
              {titleText}
            </Link>
          ) : (
            titleText
          )}
        </p>
        <p className="mt-0.5 text-[13px] text-muted">
          {episodeMeta(episode, timezone)}
          {episode.air_at_estimated ? (
            <span title={ESTIMATED_HINT} className="ml-1.5 italic">
              est.
            </span>
          ) : null}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span
            className="inline-flex max-w-full"
            title={state.label === NOT_FOR_STREAMING ? NOT_FOR_STREAMING_HINT : state.label}
          >
            <Chip tone={state.tone} className="max-w-full">
              <span className="truncate">{state.label}</span>
              {problem === null ? null : (
                <ProblemHint label={problem.label} reason={problem.reason} />
              )}
            </Chip>
          </span>
          {episode.demanded === true ? <DemandedChip episode={episode} /> : null}
        </div>
        {canDownload ? (
          <OfflineReason episodeId={episode.id} className="mt-1.5 block text-[13px]" />
        ) : null}
        {refused === null ? null : (
          <RefusalToast refusal={refused} anime={anime} className="relative z-10 mt-1.5" />
        )}
        {episode.few_seeders === true ? (
          <FewSeeders
            anime={anime}
            episodeId={episode.id}
            seeders={episode.seeders ?? null}
            canPin={canDownload}
          />
        ) : null}
        {episode.awaiting_pick === true && isAdmin ? (
          <Link
            to={SEASON_PACKS_PATH}
            className={cx(
              'relative z-10 mt-1.5 inline-flex min-h-11 items-center text-[13px] text-soft underline underline-offset-4 hover:text-text sm:min-h-0',
              FOCUS_RING,
            )}
          >
            Pick the file in Review
          </Link>
        ) : null}
      </div>

      {/*
        The row's actions, level with each other: Play, keep offline (FR-S9),
        watched, the overflow and the demand's ✕. Raised over the row's link
        overlay. The Play look on a ready row stays under the overlay, so a
        press on it is a press on the row.
      */}
      <div className="flex w-full items-center justify-end gap-2 sm:w-auto sm:shrink-0">
        {playable ? <PlayPillLook primary={primary} /> : null}
        <div className="relative z-10 flex items-center gap-2">
          {fetchable ? (
            <Link
              to={`/watch/${String(episode.id)}`}
              state={watchState}
              onClick={guard}
              aria-label={`Fetch and play episode ${number}`}
              title={PLAY_ON_DEMAND_HINT}
              className={buttonClass(rowPlayVariant(primary), 'text-[14px]', { size: 'md' })}
            >
              <PlayGlyph />
              Play
            </Link>
          ) : null}
          {canDownload ? (
            <OfflineButton
              episode={episode}
              // Any aired row keeps (FR-A17), but a trip kept on another
              // device, or not yet checked here, offers nothing to keep.
              keepable={trip?.elsewhere !== true && trip?.neutral !== true}
              trip={
                trip === undefined || trip.elsewhere === true || trip.neutral === true
                  ? null
                  : {
                      id: trip.id,
                      phase: trip.episode.phase,
                      progress: trip.episode.progress,
                      url: trip.episode.url ?? null,
                    }
              }
            />
          ) : null}
          <WatchedControl animeId={anime.id} episode={episode} />
          {episode.state === 'failed' && isAdmin ? (
            <RetryTranscode animeId={anime.id} episodeId={episode.id} />
          ) : null}
          {/* "Change release…" (FR-A13): only for an episode the viewer wants
              and nothing has landed for yet. */}
          {canDownload && episode.wanted_by_me === true && CHANGEABLE_STATES.has(episode.state) ? (
            <EpisodeMoreMenu animeId={anime.id} episodeId={episode.id} number={episode.number} />
          ) : null}
          {episode.demanded === true ? (
            <WithdrawDemand animeId={anime.id} episode={episode} />
          ) : null}
        </div>
      </div>
    </div>
  )
}

/** The words on the per-show rule control (FR-A3, M16). */
const OVERRIDE_LABEL = 'Release rules'
const OVERRIDE_HEADING = 'Release rules for this show'
const OVERRIDE_HINT =
  'Ranking rules for this show alone. Anything left empty follows the global rules; ' +
  'they apply to the next search, not to anything already downloading.'
const OVERRIDE_USE_GLOBAL = 'Use global'
const OVERRIDE_REMOVE_FAILED = 'Could not clear that.'

/**
 * The show's own group/resolution override (FR-A3), editable by an admin (M16).
 *
 * Here rather than only in Admin → Rules because this is where the question is
 * asked: an admin looking at a show whose releases keep coming from the wrong
 * group is on this page, and the rules tab has no way to *add* an override —
 * it has no show picker, and would need one that duplicated search.
 *
 * Closed, it is one chip and a quiet summary, because on all but a handful of
 * shows there is nothing to say. The draft is seeded when the form is opened,
 * not on every render, so a background refetch cannot eat half-typed edits;
 * reopening therefore always shows what the server holds.
 */
/** Three sliders: the rules chip's glyph. */
function RulesGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="h-4 w-4 fill-none stroke-current">
      <path
        d="M4 7h10M18 7h2M4 17h4M12 17h8M14 4.5v5M8 14.5v5"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
    </svg>
  )
}

function OverrideControl({ anime }: { anime: AnimeDetail }) {
  const override = anime.override ?? null
  const [open, setOpen] = useState(false)
  const [groups, setGroups] = useState('')
  const [resolution, setResolution] = useState('')
  const save = useSaveOverride()
  const remove = useRemoveOverride()

  const summary = overrideSummary(override)
  const fieldErrors = settingsFieldErrors(save.error)
  // A 422 that named no field, or anything that is not a 422 at all, still has
  // to say something.
  const generalError =
    save.isError && Object.keys(fieldErrors).length === 0 ? adminErrorMessage(save.error) : null

  function toggle() {
    if (!open) {
      setGroups(formatGroups(override?.preferred_groups ?? null))
      setResolution(override?.resolution ?? '')
      // Yesterday's refusal is not about what is in the boxes now.
      save.reset()
      remove.reset()
    }
    setOpen(!open)
  }

  function submit() {
    const parsed = parseGroups(groups)
    save.mutate(
      {
        animeId: anime.id,
        // Empty means "follow the global rule", which is what null says on the
        // wire — and saying it about both fields removes the override.
        preferred_groups: parsed.length === 0 ? null : parsed,
        resolution: resolution === '' ? null : resolution,
      },
      {
        onSuccess: () => {
          setOpen(false)
        },
      },
    )
  }

  return (
    <div className="flex w-full flex-col items-stretch gap-2 sm:w-auto sm:items-end">
      <div className="flex flex-wrap items-center gap-2.5">
        {open || summary === null ? null : (
          <span className="text-[13px] text-soft">Overrides: {summary}</span>
        )}
        {/* The admin's rules chip beside the heading (M22): the one control on
            this page a viewer never sees. */}
        <button
          type="button"
          aria-expanded={open}
          className={buttonClass('chip', 'text-[13px]', { size: 'sm', pressed: open })}
          onClick={toggle}
        >
          <RulesGlyph />
          {OVERRIDE_LABEL}
        </button>
      </div>

      {open ? (
        <form
          className={cx(CARD_CLASS, 'flex w-full flex-col gap-3 p-4 sm:w-[420px] sm:p-5')}
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
        >
          <div>
            <h3 className="font-display text-[16px] font-semibold text-text">{OVERRIDE_HEADING}</h3>
            <p className="mt-1 text-[13px] leading-[1.5] text-[var(--arc-text-muted)]">
              {OVERRIDE_HINT}
            </p>
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="override-groups" className={LABEL_CLASS}>
              Preferred release groups
            </label>
            <input
              id="override-groups"
              type="text"
              value={groups}
              placeholder="SubsPlease, Erai-raws"
              className={inputClass('w-full')}
              onChange={(event) => {
                setGroups(event.target.value)
              }}
            />
            <p className="text-[13px] text-[var(--arc-text-muted)]">
              In order of preference, separated by commas.
            </p>
            {fieldErrors.preferred_groups === undefined ? null : (
              <p role="alert" className={FIELD_ERROR_CLASS}>
                {fieldErrors.preferred_groups}
              </p>
            )}
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="override-resolution" className={LABEL_CLASS}>
              Resolution
            </label>
            <select
              id="override-resolution"
              value={resolution}
              className={inputClass('w-40')}
              onChange={(event) => {
                setResolution(event.target.value)
              }}
            >
              <option value="">{OVERRIDE_USE_GLOBAL}</option>
              {RESOLUTIONS.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
            {fieldErrors.resolution === undefined ? null : (
              <p role="alert" className={FIELD_ERROR_CLASS}>
                {fieldErrors.resolution}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="submit"
              disabled={save.isPending}
              className={buttonClass('primary', 'text-[14px]', { size: 'md' })}
            >
              {save.isPending ? 'Saving…' : 'Save'}
            </button>
            {override === null ? null : (
              <button
                type="button"
                disabled={remove.isPending}
                className={buttonClass('chip', 'text-[13px]', { size: 'sm' })}
                onClick={() => {
                  remove.mutate(anime.id, {
                    onSuccess: () => {
                      setOpen(false)
                    },
                  })
                }}
              >
                {remove.isPending ? 'Clearing…' : 'Clear'}
              </button>
            )}
          </div>

          {generalError === null ? null : (
            <p role="alert" className={FIELD_ERROR_CLASS}>
              {generalError}
            </p>
          )}
          {remove.isError ? (
            <p role="alert" className={FIELD_ERROR_CLASS}>
              {OVERRIDE_REMOVE_FAILED}
            </p>
          ) : null}
        </form>
      ) : null}
    </div>
  )
}

function Episodes({
  anime,
  isAdmin,
  canDownload,
  timezone,
  enter,
  className,
}: {
  anime: AnimeDetail
  isAdmin: boolean
  canDownload: boolean
  timezone?: string
  /** Rows rise in (`Stagger`) and progress lines grow: false on a cached first paint. */
  enter: boolean
  className?: string
}) {
  // No "no episode pictures" caption any more (owner, 2026-09-17): a row with
  // no still now falls back to the show's backdrop or its poster, so there is
  // nothing left for the line to explain. `tmdb_mapped` still decides whether
  // the page polls for stills that are on their way (`awaitingStills`).
  const here = useThisDevice()
  const offered = playableEpisode(anime.episodes)
  return (
    <section className={cx('flex flex-col gap-4', className)}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-display text-[22px] leading-tight font-semibold text-text">Episodes</h2>
        {/* The one control on this page a viewer never sees (FR-A3, M16). */}
        {isAdmin ? <OverrideControl anime={anime} /> : null}
      </div>
      {anime.episodes.length === 0 ? (
        <EmptyState message={NO_EPISODES} />
      ) : (
        <Stagger
          appear={enter}
          className={cx(CARD_CLASS, 'flex flex-col')}
          itemClassName="border-b-[0.5px] border-hairline last:border-b-0"
        >
          {anime.episodes.map((episode) => {
            const tripEpisode = anime.trip?.episodes.find((row) => row.episode_id === episode.id)
            const place =
              anime.trip === null || anime.trip === undefined ? 'here' : tripPlace(anime.trip, here)
            return (
              <EpisodeRow
                key={episode.id}
                anime={anime}
                episode={episode}
                isAdmin={isAdmin}
                canDownload={canDownload}
                timezone={timezone}
                primary={offered?.id === episode.id}
                grow={enter}
                trip={
                  anime.trip === null || anime.trip === undefined || tripEpisode === undefined
                    ? undefined
                    : {
                        id: anime.trip.id,
                        episode: tripEpisode,
                        elsewhere: place === 'elsewhere',
                        neutral: place === 'unknown',
                      }
                }
              />
            )
          })}
        </Stagger>
      )}
    </section>
  )
}

/** The side cards' words (M22 T8; the mock's Show page). */
const ON_DEVICE_TITLE = 'On this device'
const ON_DEVICE_NOTE = 'Kept inside Arc, to watch with no connection.'
const ON_DEMAND_TITLE = 'Asked for on demand'

/**
 * "On this device": the copies of this show's episodes this browser holds
 * (FR-S9), counted from the download manager's own records. Nothing at all
 * where the browser cannot keep files or holds none of this show.
 */
function OnDeviceCard({ anime }: { anime: AnimeDetail }) {
  const records = useDownloads()
  if (!canDownloadInApp()) return null
  const held = Object.values(records).filter(
    (record) => record.animeId === anime.id && record.state === 'downloaded',
  )
  if (held.length === 0) return null
  const bytes = held.reduce((sum, record) => sum + record.bytes, 0)
  return (
    <SideCard title={ON_DEVICE_TITLE}>
      <p className="text-[15px] text-soft tabular-nums">
        {`${String(held.length)} ${held.length === 1 ? 'episode' : 'episodes'} of this show, ${formatSize(bytes)}.`}
      </p>
      <p className="text-[13px] text-muted">{ON_DEVICE_NOTE}</p>
    </SideCard>
  )
}

/**
 * "Asked for on demand": the viewer's open demands across every show
 * (`anime.demand.open`, FR-A14), each a link into the player, and how many of
 * the cap they use. The ✕ that withdraws one stays on its row and in the
 * cap's refusal; this card only says where they are.
 */
function OnDemandCard({ anime }: { anime: AnimeDetail }) {
  const demand = anime.demand
  if (demand === undefined || demand.open.length === 0) return null
  const used = String(demand.open.length)
  return (
    <SideCard title={ON_DEMAND_TITLE}>
      <p className="text-[15px] text-soft tabular-nums">
        {demand.max > 0
          ? `${used} of ${String(demand.max)} in use across your shows.`
          : `${used} open across your shows.`}
      </p>
      <ul className="flex flex-col">
        {demand.open.map((row) => (
          <li key={row.episode_id}>
            <Link
              to={`/watch/${String(row.episode_id)}`}
              className={cx(
                'flex min-h-11 items-center justify-between gap-3 rounded-[10px] text-[15px] text-text hover:text-accent-bright',
                FOCUS_RING,
              )}
            >
              <span className="min-w-0 truncate">{`${row.title} · Episode ${String(row.number)}`}</span>
            </Link>
          </li>
        ))}
      </ul>
    </SideCard>
  )
}

/**
 * "Next season": the show's sequel, when Arc has a page for it — one card
 * that goes there. A sequel the catalogue has not pulled in is left to the
 * franchise shelf, which says so.
 */
function NextSeasonCard({ anime }: { anime: AnimeDetail }) {
  const sequel = anime.relations.find(
    (relation) => AFTER.has(relation.relation_type) && relationPage(relation) !== null,
  )
  const to = sequel === undefined ? null : relationPage(sequel)
  if (sequel === undefined || to === null) return null
  return (
    <SideCard
      to={to}
      eyebrow="Next season"
      title={sequel.title.preferred}
      sub={relationKind(sequel)}
      image={sequel.cover_large_url ?? sequel.cover_url ?? null}
    />
  )
}

/**
 * The cards beside the episodes (the mock's right column): on a wide screen a
 * column of its own, on a phone under the episodes. Each card decides whether
 * it has anything to say; the column renders nothing when none does — the
 * `empty:hidden` keeps an empty column from taking its share of the row.
 */
function SideCards({ anime, signedIn }: { anime: AnimeDetail; signedIn: boolean }) {
  return (
    <aside
      aria-label="About this show"
      className="flex min-w-0 flex-[1_1_300px] flex-col gap-5 empty:hidden lg:max-w-[360px]"
    >
      {signedIn ? <OnDeviceCard anime={anime} /> : null}
      <OnDemandCard anime={anime} />
      <NextSeasonCard anime={anime} />
    </aside>
  )
}

/**
 * The server drops a relation that names neither catalogue, so at least one of
 * the two external ids is always set and the pair identifies the row — which
 * Arc's own id cannot do here, being null for anything not in the catalogue.
 */
function relationKey(relation: AnimeRelation): string {
  return `${relation.relation_type}:${relation.anilist_id ?? '-'}:${relation.mal_id ?? '-'}`
}

/** Arc's page for a related title, or null when nothing has pulled it in yet. */
function relationPage(relation: AnimeRelation): string | null {
  const id = relation.anime_id ?? relation.id
  return id === null || id === undefined ? null : `/anime/${String(id)}`
}

/** Drops the parts the catalogue has no answer for, rather than showing gaps. */
function joinParts(parts: (string | null | undefined)[]): string {
  return parts
    .filter((part): part is string => part !== null && part !== undefined && part !== '')
    .join(' · ')
}

/**
 * "TV · 23 episodes · 2021" for a related show Arc has cached, and
 * "TV · Sequel" for one it does not — where there are no counts to give, the
 * relation itself is the most informative thing left to say.
 */
function relationKind(relation: AnimeRelation): string {
  const counts = joinParts([
    relation.episodes === null || relation.episodes === undefined
      ? null
      : `${String(relation.episodes)} episodes`,
    relation.season_year === null || relation.season_year === undefined
      ? null
      : String(relation.season_year),
  ])
  return counts === ''
    ? joinParts([relation.format, humanize(relation.relation_type)])
    : joinParts([relation.format, counts])
}

interface FranchiseCard {
  key: string
  /** Arc's page for it, or null when nothing has pulled the title in yet. */
  to: string | null
  title: string
  /** "TV · Sequel", or the counts for the show being viewed. */
  kind: string
  art: string | null
  /** Watch order, or "—" for a title that sits outside the line. */
  order: string
  current: boolean
}

/** Relations that come before this show, and the ones that come after. */
const BEFORE = new Set(['PREQUEL', 'PARENT'])
const AFTER = new Set(['SEQUEL'])

/**
 * "The franchise, in order" (the design's anime-specific rail).
 *
 * Arc holds a flat list of direct relations, not a chain, so the order it can
 * honestly state is: what precedes this show, this show, what follows it.
 * Everything else — side stories, spin-offs, recaps, alternative versions —
 * carries "—" rather than a number it has not earned, and keeps its relation
 * type in the kind line, which is the only thing the catalogue knows about it
 * beyond the format.
 */
function franchiseCards(anime: AnimeDetail): FranchiseCard[] {
  const before = anime.relations.filter((relation) => BEFORE.has(relation.relation_type))
  const after = anime.relations.filter((relation) => AFTER.has(relation.relation_type))
  const aside = anime.relations.filter(
    (relation) => !BEFORE.has(relation.relation_type) && !AFTER.has(relation.relation_type),
  )

  function card(relation: AnimeRelation, order: string): FranchiseCard {
    return {
      key: relationKey(relation),
      to: relationPage(relation),
      title: relation.title.preferred,
      kind: relationKind(relation),
      art: relation.cover_large_url ?? relation.cover_url ?? null,
      order,
      current: false,
    }
  }

  const ownKind = joinParts([
    anime.format,
    anime.episode_count === null ? null : `${String(anime.episode_count)} episodes`,
    anime.season_year === null ? null : String(anime.season_year),
  ])

  return [
    ...before.map((relation, index) => card(relation, String(index + 1))),
    {
      key: 'current',
      to: null,
      title: anime.title.preferred,
      kind: ownKind,
      art: keyVisual(anime),
      order: String(before.length + 1),
      current: true,
    },
    ...after.map((relation, index) => card(relation, String(before.length + 2 + index))),
    ...aside.map((relation) => card(relation, '—')),
  ]
}

function FranchiseTile({ card }: { card: FranchiseCard }) {
  return (
    <article className="relative w-[160px]">
      <Artwork url={card.art} shape="key" className="w-full">
        <span className="absolute top-2.5 left-2.5 inline-flex h-[22px] items-center rounded-full border-[0.5px] border-hairline-strong bg-[rgba(10,15,13,0.78)] px-[9px] text-[11px] font-semibold tabular-nums text-text">
          {card.order}
        </span>
      </Artwork>
      <p className="mt-3 text-[15px] leading-tight font-semibold text-pretty text-text">
        {card.to === null ? (
          <span title={card.current ? undefined : UNLINKED_RELATION_HINT}>{card.title}</span>
        ) : (
          <Link
            to={card.to}
            className={cx('after:absolute after:inset-0 after:rounded-art', FOCUS_RING)}
          >
            {card.title}
          </Link>
        )}
      </p>
      <p className="mt-1 text-[13px] text-muted">
        {card.current ? `${card.kind === '' ? '' : `${card.kind} · `}This show` : card.kind}
      </p>
    </article>
  )
}

function Franchise({ anime }: { anime: AnimeDetail }) {
  if (anime.relations.length === 0) return null

  return (
    <Shelf
      title="The franchise, in order"
      lede={FRANCHISE_LEDE}
      className="mt-14"
      scrollerClassName="gap-5"
    >
      {franchiseCards(anime).map((card) => (
        <FranchiseTile key={card.key} card={card} />
      ))}
    </Shelf>
  )
}

/**
 * "Made by" — the studio as an auteur credit, and whatever staff the
 * catalogue published. MAL publishes none, so the section is often just the
 * studio, and nothing at all when even that is unknown.
 */
function credits(anime: AnimeDetail): AnimeCredit[] {
  const sent = anime.credits ?? []
  const hasStudio = sent.some((credit) => credit.role.toLowerCase() === 'studio')
  if (hasStudio || anime.studio === null) return sent
  return [{ role: 'Studio', name: anime.studio }, ...sent]
}

function MadeBy({ anime }: { anime: AnimeDetail }) {
  const rows = credits(anime)
  if (rows.length === 0) return null

  return (
    <section className="mt-14 max-w-[720px]">
      <h2 className="font-display text-[22px] leading-tight font-semibold text-text">Made by</h2>
      <div className={cx(CARD_CLASS, 'mt-4 flex flex-col px-5')}>
        {rows.map((credit) => (
          <div
            key={`${credit.role}:${credit.name}`}
            className="flex items-baseline gap-5 border-b-[0.5px] border-hairline py-3.5 last:border-b-0"
          >
            <span className="w-[120px] shrink-0 text-[15px] text-muted sm:w-[190px]">
              {credit.role}
            </span>
            <span className="min-w-0 flex-1 text-[16px] text-text">{credit.name}</span>
          </div>
        ))}
      </div>
    </section>
  )
}

/** Why "Prepare for a trip" is not offered on this device (FR-A12, FR-S9). */
const TRIP_NO_STORAGE =
  'Trips need a browser that can keep episodes inside Arc — open Arc from the Home Screen on an iPad or iPhone.'
const TRIP_NO_CODEC = 'This device can’t play Arc’s small copies, so it can’t prepare a trip.'

/**
 * Whether this browser can keep a trip (OPFS, workers, and the copies' video
 * format), or the sentence saying why not.
 */
function tripSupport(anime: AnimeDetail): string | null {
  if (!canDownloadInApp()) return TRIP_NO_STORAGE
  if (!tripCodecsPlayable(anime, canPlayTypeHere)) return TRIP_NO_CODEC
  return null
}

const PIN_LABEL = 'Keep files'
const PIN_WORKING = 'Saving…'
const PIN_HINT_OFF =
  'Keep this show’s episodes on the server after you watch them. Without it, a watched ' +
  'episode is deleted a few hours later and fetched again if anyone wants it.'
const PIN_HINT_ON =
  'Arc keeps this show’s episodes after watching. Only a full disk can still remove them. ' +
  'Press to stop keeping them.'
const PIN_FAILED = 'Could not change “Keep files”. Try again.'

/**
 * "Keep files" (spec §4.9 FR-T8, M20).
 *
 * Arc deletes a watched episode a few hours after the last person finished it
 * (FR-T1). A pin keeps the show's files instead — for a show somebody rewatches,
 * or one whose release is hard to find again. It is per user, and the server
 * keeps the files if anyone has pinned the show; the disk floor (FR-T6) may
 * still evict them as a last resort. A toggle with `aria-pressed`.
 */
/** A push pin: "Keep files" (the mock's glyph). */
function PinGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className="h-[18px] w-[18px] fill-none stroke-current"
    >
      <path
        d="M12 17v5M8 3h8l-1 7 3 4H6l3-4z"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function PinControl({ anime }: { anime: AnimeDetail }) {
  const setPinned = useSetPinned(anime.id)
  const pinned = anime.pinned === true

  return (
    <div className="flex flex-col items-start">
      {/* The accessible name stays "Keep files" while saving; the busy
          state is `aria-busy` and the visible label. */}
      <Button
        pressed={pinned}
        disabled={setPinned.isPending}
        aria-label={PIN_LABEL}
        aria-busy={setPinned.isPending}
        title={pinned ? PIN_HINT_ON : PIN_HINT_OFF}
        onClick={() => {
          setPinned.mutate(!pinned)
        }}
      >
        <span className="inline-flex items-center gap-[8px]" aria-hidden="true">
          {setPinned.isPending ? null : pinned ? <CheckGlyph /> : <PinGlyph />}
          {setPinned.isPending ? PIN_WORKING : PIN_LABEL}
        </span>
      </Button>
      {setPinned.isError ? (
        <p role="alert" className="mt-1.5 text-[13px] text-error">
          {PIN_FAILED}
        </p>
      ) : null}
    </div>
  )
}

const REWATCH_LABEL = 'Rewatch'
const REWATCH_WORKING = 'Saving…'
const REWATCH_HINT_OFF =
  'Watch this show again without touching your list or MyAnimeList. Arc fetches ahead as usual.'
const REWATCH_HINT_ON = 'Press to end the rewatch. Your list stays as it is.'
/** The line under the badge: what a pass does not do (FR-W7). */
const REWATCH_NOTE = 'Your list and MyAnimeList are left as they are.'

/** "Rewatching · ep 3 / 12": the pass's position and where it ends (FR-W7). */
function rewatchBadge(position: number, total: number): string {
  return `Rewatching · ep ${String(position)} / ${String(total)}`
}

/**
 * Rewatch mode's switch (spec FR-W7, M21).
 *
 * A toggle with `aria-pressed`, beside "Keep files": on opens a pass (`PUT
 * /api/anime/{id}/rewatch`), off ends it (`DELETE`). In a pass the show's
 * watched marks, the hero's pick and the home shelves read the pass, and no
 * watch of it writes to the list or to MyAnimeList. The server's 409 (no
 * aired episode yet) is said under it.
 */
function RewatchControl({ anime }: { anime: AnimeDetail }) {
  const rewatch = useRewatch(anime.id)
  const on = anime.rewatch !== null && anime.rewatch !== undefined

  return (
    <div className="flex flex-col items-start">
      <Button
        pressed={on}
        disabled={rewatch.isPending}
        aria-label={REWATCH_LABEL}
        aria-busy={rewatch.isPending}
        title={on ? REWATCH_HINT_ON : REWATCH_HINT_OFF}
        onClick={() => {
          rewatch.mutate(!on)
        }}
      >
        <span className="inline-flex items-center gap-[8px]" aria-hidden="true">
          {on && !rewatch.isPending ? <CheckGlyph /> : null}
          {rewatch.isPending ? REWATCH_WORKING : REWATCH_LABEL}
        </span>
      </Button>
      {rewatch.isError ? (
        <p role="alert" className="mt-1.5 text-[13px] text-[var(--arc-error)]">
          {rewatchErrorMessage(rewatch.error)}
        </p>
      ) : null}
    </div>
  )
}

/**
 * The hero's primary action (M21): play the first unwatched aired episode —
 * straight to the player when it is ready or its copy is on this device (the
 * same rule as the row), with the demand flag otherwise, and the page's
 * refusal said in place of the navigation.
 */
function HeroPlay({
  anime,
  episode,
  canDownload,
}: {
  anime: AnimeDetail
  episode: EpisodeOut
  canDownload: boolean
}) {
  const [refused, setRefused] = useState<DemandRefusalInfo | null>(null)
  const record = useDownload(episode.id)
  const onDevice = canDownload && record?.state === 'downloaded'
  const ready = episode.state === 'ready' || onDevice
  const refusal = ready ? null : refusalFor(anime, episode)
  const state: WatchState | undefined = ready ? undefined : { demand: true }
  return (
    <div className="flex flex-col items-start">
      <Link
        to={`/watch/${String(episode.id)}`}
        state={state}
        onClick={(event) => {
          if (refusal === null) return
          event.preventDefault()
          setRefused(refusal)
        }}
        title={ready ? undefined : PLAY_ON_DEMAND_HINT}
        className={buttonClass('primary')}
      >
        <PlayGlyph />
        {`Play episode ${String(episode.number)}`}
      </Link>
      {refused === null ? null : (
        <RefusalToast refusal={refused} anime={anime} className="mt-1.5 max-w-[46ch]" />
      )}
    </div>
  )
}

/**
 * The header's backdrop (M22 T8): the show's wide art behind the whole
 * header, under a gradient that darkens toward the words, and fading into the
 * ground at the bottom.
 *
 * Which art is the M15 frame's rule, kept (owner, 2026-09-12/13; see
 * `HeroFrame`): a TMDB backdrop (16:9 by construction) or a banner no wider
 * than {@link MAX_BANNER_ASPECT} fills it on the first render; a banner of
 * unknown shape is measured off-frame first (`AspectProbe`); anything else —
 * an AniList strip, no wide art at all — gets the poster blurred past
 * recognition and darkened as a colour wash, never the poster stretched.
 * Decorative throughout: the crisp poster beside the title is the picture.
 */
function HeroBackdrop({ anime }: { anime: AnimeDetail }) {
  const wide = heroArt(anime)
  const art = wide.url
  const known = useKnownAspect(art)
  const aspect = wide.aspect ?? known
  const fills = art !== null && aspect !== null && aspect <= MAX_BANNER_ASPECT
  const wash = fills ? null : (keyVisual(anime) ?? art)

  return (
    <>
      <div
        aria-hidden="true"
        data-hero-layer=""
        className="pointer-events-none absolute inset-0 -z-10 overflow-hidden"
      >
        {fills ? (
          <img
            src={art}
            alt=""
            loading="eager"
            decoding="async"
            data-hero-art=""
            className="h-full w-full object-cover object-[center_30%]"
          />
        ) : wash === null ? null : (
          <img
            src={wash}
            alt=""
            aria-hidden="true"
            loading="eager"
            decoding="async"
            data-hero-backdrop=""
            className="h-full w-full scale-125 object-cover opacity-50 blur-[40px]"
          />
        )}
        {/* Dark toward the words: across the header from the left on a wide
            screen, over all of it on a phone, where the words run full width. */}
        <div className="absolute inset-0 bg-[rgba(10,15,13,0.62)] sm:bg-[linear-gradient(90deg,var(--arc-ground)_0%,rgba(10,15,13,0.86)_42%,rgba(10,15,13,0.2)_85%)]" />
        <div className="absolute inset-x-0 bottom-0 h-[55%] bg-[linear-gradient(180deg,rgba(10,15,13,0)_0%,var(--arc-ground)_100%)]" />
      </div>
      {/* The probe reports into the store `useKnownAspect` reads, so the
          answer outlives this mount. */}
      {art !== null && aspect === null ? <AspectProbe url={art} /> : null}
    </>
  )
}

/** "TV · Releasing": the header's eyebrow, from what the catalogue knows. */
function eyebrow(anime: AnimeDetail): string {
  return joinParts([anime.format, anime.status === null ? null : humanize(anime.status)])
}

/**
 * The backdrop header (M22 T8; the mock's Show page): the poster beside the
 * Sora title, the facts as chips and lines, and the pill actions — Play next
 * (the teal one), list status and score, Rewatch, Prepare for a trip, Keep
 * files — then the notes that explain them.
 */
function Hero({
  anime,
  timezone,
  canTrip,
}: {
  anime: AnimeDetail
  timezone?: string
  /** `me` has loaded. Also gates "Keep files". */
  canTrip: boolean
}) {
  const hasTrip = anime.trip !== null && anime.trip !== undefined
  const tripBlocked =
    canTrip && !hasTrip && tripCandidates(anime).length > 0 ? tripSupport(anime) : null
  const alternatives = altTitles(anime)
  const entry = anime.list_entry
  const playable = playableEpisode(anime.episodes)
  const kicker = eyebrow(anime)

  return (
    <section className="relative isolate overflow-hidden rounded-[28px] border-[0.5px] border-hairline bg-[#0C2A2B]">
      <HeroBackdrop anime={anime} />

      <div className="flex flex-wrap items-start gap-x-8 gap-y-5 px-5 pt-6 pb-7 sm:px-8 sm:pt-12 sm:pb-10 lg:px-10 lg:pt-16">
        {/* The one crisp copy of the poster, at its own 2:3: never stretched. */}
        <div data-hero-poster="" className="w-[112px] shrink-0 sm:w-[180px] lg:w-[220px]">
          <Artwork
            url={keyVisual(anime)}
            shape="key"
            radius="hero"
            eager
            className="w-full shadow-[0_18px_40px_rgba(0,0,0,0.45)]"
          />
        </div>

        <div className="flex min-w-0 flex-[999_1_420px] flex-col gap-3.5">
          {kicker === '' ? null : (
            <p className="text-[13px] font-semibold tracking-[0.12em] text-accent uppercase">
              {kicker}
            </p>
          )}
          <div>
            <h1 className="font-display text-[clamp(30px,4.4vw,54px)] leading-[1.05] font-bold tracking-[-0.02em] text-pretty text-text">
              {anime.title.preferred}
            </h1>
            {alternatives === '' ? null : (
              <p className="mt-2 font-jp text-[16px] tracking-[0.02em] text-soft">{alternatives}</p>
            )}
          </div>

          {anime.genres.length === 0 && anime.rewatch == null ? null : (
            <ul className="flex flex-wrap gap-2">
              {anime.rewatch === null || anime.rewatch === undefined ? null : (
                <li>
                  <Chip tone="rewatch" size="md">
                    {rewatchBadge(anime.rewatch.position, anime.rewatch.total)}
                  </Chip>
                </li>
              )}
              {anime.genres.map((genre) => (
                <li key={genre}>
                  <Chip tone="neutral" size="md">
                    {genre}
                  </Chip>
                </li>
              ))}
            </ul>
          )}

          <p className="text-[14px] text-soft">{metaLine(anime)}</p>

          {anime.synopsis === null || anime.synopsis === '' ? null : (
            <p className="max-w-[640px] text-[15px] leading-[1.6] whitespace-pre-line text-soft">
              {anime.synopsis}
            </p>
          )}

          <div className="mt-1 flex flex-wrap items-start gap-2.5">
            {playable === null ? (
              <Button variant="primary" disabled>
                {NOTHING_READY}
              </Button>
            ) : (
              <HeroPlay anime={anime} episode={playable} canDownload={canTrip} />
            )}
            <ListStatusControl
              animeId={anime.id}
              status={anime.list_status}
              className={PILL_WRAP_FORCED}
            />
            {entry === null ? null : <ScoreControl animeId={anime.id} score={entry.score} />}
            <RewatchControl anime={anime} />
            {canTrip && !hasTrip && tripBlocked === null ? <TripControl anime={anime} /> : null}
            {canTrip ? <PinControl anime={anime} /> : null}
          </div>
          {tripBlocked === null ? null : <p className="text-[13px] text-muted">{tripBlocked}</p>}

          {anime.rewatch === null || anime.rewatch === undefined ? null : (
            <p className="text-[13px] text-muted">{REWATCH_NOTE}</p>
          )}

          <DormantNote anime={anime} />
          <WaitingNote anime={anime} />

          <div className="flex flex-col gap-1">
            {anime.source === null || FALLBACK_NOTICES[anime.source] === undefined ? null : (
              <p className="text-[14px] text-muted">{FALLBACK_NOTICES[anime.source]}</p>
            )}

            {anime.next_airing === null ? null : (
              <p className="text-[14px] text-muted">
                {`Next episode: ${String(anime.next_airing.episode)} airs ${formatAirDate(anime.next_airing.at, timezone)}`}
              </p>
            )}

            {entry === null ? null : (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <p className="text-[14px] text-muted">
                  {`Watched ${String(watchedThrough(anime, entry.progress))} / ${anime.episode_count === null ? '?' : String(anime.episode_count)}`}
                </p>
                <MalSyncIndicator sync={entry.mal_sync} />
              </div>
            )}

            <ExternalLinks anime={anime} />
          </div>
        </div>
      </div>
    </section>
  )
}

/**
 * Show page (spec §5, §4.6 FR-W2, roadmap M3): catalogue detail, the viewer's
 * list controls, and every episode with the state Arc has it in (spec §6).
 */
export function Show() {
  const { id } = useParams()
  const animeId = Number(id)
  const { data: me } = useMe()
  const { data: anime, isPending, isError, isFetching, error, refetch } = useAnime(animeId)
  // Rows rise in when the show arrives after the first paint, and not when it
  // was already cached (spec §5 "Motion"); another show is a new view.
  const enter = useEntrance(anime !== undefined, animeId)

  if (!Number.isInteger(animeId) || animeId <= 0) {
    return <NotFoundState />
  }

  if (isPending) {
    return (
      <>
        <Skeleton shape="hero" />
        <Skeleton shape="row" count={5} label={null} className="mt-10" />
      </>
    )
  }

  if (isError) {
    if (isStatus(error, 404)) return <NotFoundState />
    return (
      <ErrorState
        message={catalogErrorMessage(error, 'Could not load this show.')}
        pending={isFetching}
        onRetry={() => {
          void refetch()
        }}
      />
    )
  }

  const timezone = me?.timezone

  return (
    <div>
      <Hero anime={anime} timezone={timezone} canTrip={me != null} />
      {me != null && anime.trip !== null && anime.trip !== undefined ? (
        <TripPanel trip={anime.trip} />
      ) : null}
      <div className="mt-10 flex flex-wrap items-start gap-8">
        <Episodes
          anime={anime}
          isAdmin={me?.role === 'admin'}
          // Off until `me` has loaded rather than flashing on and then away.
          canDownload={me != null}
          timezone={timezone}
          enter={enter}
          className="min-w-0 flex-[999_1_560px]"
        />
        <SideCards anime={anime} signedIn={me != null} />
      </div>
      <Franchise anime={anime} />
      <MadeBy anime={anime} />
    </div>
  )
}

function NotFoundState() {
  return (
    <section className="max-w-[74ch]">
      <h1 className="font-display text-[40px] leading-[1.08] font-bold tracking-[-0.02em] text-text">
        Show not found
      </h1>
      <p className="mt-4 text-[16px] leading-[1.55] text-soft">Arc has no anime with that id.</p>
      <Link className={buttonClass('secondary', 'mt-7')} to="/search">
        Back to search
      </Link>
    </section>
  )
}
