/**
 * Catalogue and list-state data layer (spec §4.1 FR-C1/FR-C2, §4.6 FR-W2,
 * roadmap M3).
 *
 * Search results, the show page, the schedule, the home dashboard and "my
 * list" all describe the same anime, and all of them carry the viewer's list
 * status. Setting a status therefore has to land in every cache that shows it:
 * the mutation patches each one directly, so a select never snaps back to its
 * old value while the correcting refetch is in flight, and then invalidates
 * them so the server's own arithmetic — `following`, "behind by N" — replaces
 * the patch a moment later.
 */

import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { ApiError, apiFetch } from '@/lib/api'
import { errorDetail } from '@/lib/auth'
import { animePayloadKey, withRemembered } from '@/offline/cache'
// Type-only, and erased under `verbatimModuleSyntax`: `mal.ts` imports values
// from here, so this must never become a runtime import.
import type { MalSync } from '@/lib/mal'
import type { Trip } from '@/lib/trips'
// `recs.ts` only imports types from here, so this direction is the runtime one.
import { RECS_QUERY_KEY, type RecsPage } from '@/lib/recs'
import {
  HOME_QUERY_KEY,
  isFollowing,
  SCHEDULE_QUERY_KEY,
  type HomePage,
  type ScheduleEntry,
  type SchedulePage,
} from '@/lib/schedule'

export type ListStatus = 'watching' | 'planned' | 'on_hold' | 'dropped' | 'completed'

/** Order shown in every status control. */
export const LIST_STATUSES: readonly ListStatus[] = [
  'watching',
  'planned',
  'on_hold',
  'dropped',
  'completed',
]

export const LIST_STATUS_LABELS: Record<ListStatus, string> = {
  watching: 'Watching',
  planned: 'Plan to watch',
  on_hold: 'On hold',
  dropped: 'Dropped',
  completed: 'Completed',
}

/** Narrows a wire string — a select's value, a MAL log entry — to a status. */
export function isListStatus(value: string): value is ListStatus {
  return (LIST_STATUSES as readonly string[]).includes(value)
}

export interface AnimeTitle {
  romaji: string | null
  english: string | null
  native: string | null
  /** English if there is one, else romaji: the server never sends this null. */
  preferred: string
}

/**
 * Which catalogue a record was last filled from (spec §4.1 FR-C6).
 *
 * `'offline'` is the weekly import of the manami database (M15.5): a summary
 * good enough for a card, filled in only where no live source has said
 * anything, and replaced by the first AniList or MAL payload for the show.
 */
export type CatalogSource = 'anilist' | 'mal' | 'offline'

export interface AnimeSummary {
  /**
   * Arc's own id (FR-C6). Opaque to the client — it is what routes and every
   * `/api/anime/*` and `/api/list/*` call use. The catalogue ids below are for
   * display and outbound links only; never call the API with one.
   */
  id: number
  title: AnimeTitle
  format: string | null
  /** Total episode count; null while a show airs without a known count. */
  episodes: number | null
  /** AniList's airing status ("FINISHED", "RELEASING", …); null if unknown. */
  status: string | null
  season: string | null
  season_year: number | null
  cover_url: string | null
  /**
   * The key visual at AniList's largest size (M15). Optional on the wire: a
   * record filled from MAL has only the small cover, and fixtures written
   * before this pass omit it — so every reader goes through `keyVisual`,
   * which falls back to `cover_url` rather than rendering a missing image.
   */
  cover_large_url?: string | null
  /**
   * The 21:9 banner (M15), or null — the ordinary case for a record filled
   * from MAL, which publishes none. Optional on the wire like the two fields
   * below it; a hero falls back to the key visual rather than to nothing.
   */
  banner_url?: string | null
  /**
   * TMDB's 16:9 backdrop (owner, 2026-09-13), or null — the ordinary case
   * until the enrichment has reached the show, and for every row of a
   * deployment with no TMDB key.
   *
   * The art both wide frames actually want: `banner_url` above is a ~4.75:1
   * strip, and neither the 21:9 hero nor the 16:9 card will show a picture
   * that shape. `bannerArt` prefers this and falls back to the banner, so no
   * component reads either field directly.
   */
  backdrop_url?: string | null
  /**
   * AniList's genres for this show (M15), in its order. Optional and possibly
   * empty: it is what Browse's chips are built from, and a result that
   * carries none simply matches no chip.
   */
  genres?: string[]
  /**
   * The animation studio (M15), or null. Optional on the wire; a row without
   * one falls back to format and year, never to a blank after a separator.
   */
  studio?: string | null
  /**
   * How many people have the show on a list (AniList `popularity`, MAL
   * `num_list_users`), or null. Unlike the three fields above it is a real
   * summary column — it is in AniList's search fragment — so a card carries it
   * as soon as a search returns it.
   *
   * It is a ranking key, never a number to render: "47,318 people" is a
   * different claim from "popular", and Arc makes neither. Watch Now's hero
   * sorts the season by it (`rankSeason`).
   */
  popularity?: number | null
  /**
   * The mean score on AniList's 0–100 scale — MAL's 0–10 is scaled on the way
   * in, so one number means one thing whichever source answered — or null.
   *
   * Null on a source that publishes none and on an unaired show nobody has
   * rated, which is why it is never rendered as "0 %".
   */
  average_score?: number | null
  /** AniList's id, once the show has been seen there. */
  anilist_id: number | null
  /** MyAnimeList's id, once the show has been seen there. */
  mal_id: number | null
  /**
   * The catalogue that last filled this record. `mal` means AniList was
   * unavailable, so air dates are estimates until it comes back (FR-C6).
   */
  source: CatalogSource | null
  /** The viewer's status for this show, or null when it is not on their list. */
  list_status: ListStatus | null
}

export interface AnimeSearchResponse {
  results: AnimeSummary[]
  page: number
  has_next: boolean
}

/**
 * The Nyaa release Arc picked for an episode, once the ranked rules have
 * chosen one (spec §4.2 FR-A3). `title` is the raw release name and is always
 * set; everything the filename parser could not pull out of it is null.
 */
export interface EpisodeRelease {
  group: string | null
  resolution: string | null
  title: string
  seeders: number | null
  /**
   * Whether this episode is one selected file of a batch (FR-A4, FR-A11). The
   * group, the title and the resolution are then the *pack's* — true of every
   * file in it — and the percentage beside them is this episode's own file's,
   * which is why the row says where it is coming from rather than showing a
   * season pack's name as though it were a release of one episode. Optional on
   * the wire so a cached payload from before batches still parses.
   */
  batch?: boolean
  /** A person chose this release by hand (FR-A13). Optional on the wire. */
  manual?: boolean
}

/**
 * What the transcode actually produced, once an episode is `ready` (spec §4.4
 * FR-P3). `duration` is in seconds; the languages are the tracks that were
 * kept, and are null when the source had none to keep.
 */
export interface EpisodeRendition {
  duration: number
  width: number
  height: number
  subtitle_lang: string | null
  audio_lang: string | null
  /**
   * How it was made (M20): `remux` (subtitles as a text track) or `transcode`
   * (subtitles burned into the picture). Optional on the wire: read only to
   * tell a burned-in picture apart (FR-S11).
   */
  kind?: string
}

/**
 * What the last search for an episode asked and saw (FR-A7, 2026-09-14).
 *
 * The server sends it only while Arc is still looking — `wanted`, `searching`,
 * or `unavailable` and retrying daily — and only once a search has actually
 * run. `forms` is how many query forms it built and `results` how many
 * distinct releases they returned between them before the filter, which is the
 * pair that tells a viewer which half is stuck: no results at all means Nyaa
 * has never heard of any name Arc asked by. `next_at` is when the queued
 * retry runs, or null when none is queued.
 */
export interface EpisodeSearch {
  at: string
  forms: number
  results: number
  next_at: string | null
}

/**
 * Where an episode's watched mark came from — and, folded into the same value,
 * whether the viewer can take it back (FR-W5, owner 2026-09-13).
 *
 * `arc` is a mark Arc can undo: the un-mark clears a completion row of its own
 * or lowers the list past this episode, and either way the tick goes. So `arc`
 * means "this pill is a button". `progress` is an episode *under* the latest
 * watched one — watched on the list's word, with nothing to undo, because the
 * un-mark only ever moves the line by one.
 */
export type WatchedSource = 'arc' | 'progress'

/** Arc's own per-episode state machine (spec §6). */
export interface EpisodeOut {
  id: number
  number: number
  title: string | null
  /**
   * The 16:9 episode thumbnail (M15), or null — the ordinary case for an
   * episode that has not aired and for any show whose detail came from MAL.
   * Optional on the wire for the same reason `cover_large_url` is.
   */
  still_url?: string | null
  air_at: string | null
  /**
   * True when `air_at` was synthesised from a MAL broadcast slot because
   * AniList was unavailable (FR-C6); AniList data replaces it later.
   */
  air_at_estimated: boolean
  aired: boolean
  state: string
  /**
   * Whether the viewer has watched it (FR-W5): either Arc holds a completion
   * row for them, or the episode's number is at or below their list progress
   * — which is how a list imported from MyAnimeList at episode 9 marks nine
   * episodes watched. The server decides; nothing here recomputes it.
   */
  watched: boolean
  /**
   * Which of the two said so, or null when the episode is not watched — and
   * therefore whether the control is actionable. Only `arc` can be taken back,
   * so a `progress` episode's control is a word rather than a button. Optional
   * on the wire so a cached payload from before FR-W5 still parses.
   */
  watched_source?: WatchedSource | null
  /**
   * How far the transfer has got, 0–1, while the episode is `downloading` or
   * `downloaded`; null in every other state (FR-A7).
   */
  download_progress: number | null
  /**
   * How far the transcode has got, 0–1, while the episode is `preparing`;
   * null before ffmpeg has reported anything and in every other state (FR-P4).
   */
  prepare_progress: number | null
  /** Why the transcode broke — the tail of ffmpeg's own error; set only for `failed` (FR-P4). */
  failure_reason: string | null
  /** Why the retry window closed without a release; set only for `unavailable` (FR-A6). */
  unavailable_reason: string | null
  /**
   * What the last search asked and saw, while Arc is still looking (FR-A7).
   * Null everywhere else and until the first attempt has run; optional on the
   * wire so a cached payload from before 2026-09-14 still parses.
   */
  search?: EpisodeSearch | null
  /** The chosen release, once there is one (FR-A3). */
  release: EpisodeRelease | null
  /** What the transcode produced; sent once the episode is `ready` (FR-P3). */
  rendition: EpisodeRendition | null
  /**
   * Where the episode downloads as one MP4 file (FR-S7), sent exactly when
   * `rendition` is — so only for a `ready` episode. Built by the server beside
   * the route that answers it, like the player's `playlist_url`; nothing here
   * assembles a media path. Optional on the wire so a cached payload from
   * before 2026-10-04 still parses.
   */
  download_url?: string | null
  /**
   * The episode's smaller copy for devices (FR-P6, FR-S9, M19), or null.
   * Optional on the wire so a cached payload from before 2026-10-05 parses.
   */
  offline?: OfflineCopyOut | null
  /**
   * True when the episode is wanted only by somebody's trip (FR-A12) and is
   * not ready: it is being made into a small copy for a device, and is not
   * prepared for streaming unless somebody's look-ahead comes to want it. The
   * same for every viewer; the show page says "Not prepared for streaming"
   * to anyone whose trip does not hold it.
   * Optional on the wire so a cached payload from before M19 parses.
   */
  trip_only?: boolean
  /**
   * Whether the viewer has a live want on this episode — window, sample or
   * trip (FR-A13). The row offers "Change release…" only then. Optional on
   * the wire so a cached payload from before 2026-10-06 parses.
   */
  wanted_by_me?: boolean
  /**
   * The viewer may press play on this episode and have Arc fetch it now
   * (FR-A14, M21): it has aired and is not ready. Whether a press would be
   * refused right now is {@link AnimeDetail.demand}'s `refusal`, not this
   * flag. Never true on a ready episode. Optional on the wire so a payload
   * from before M20 T5 parses as false.
   */
  fetchable?: boolean
  /**
   * The viewer has an open demand on this episode (FR-A14, M21): the row
   * reads "Fetching on request" with a ✕ that withdraws it. Show page only;
   * optional on the wire so an older payload parses as false.
   */
  demanded?: boolean
  /**
   * The viewer has an open keep on this episode (FR-A17, M22): Download was
   * pressed while it was not ready, and no device of theirs has reported
   * holding it since. Show page only; optional on the wire so an older
   * payload parses as false.
   */
  kept?: boolean
  /**
   * The live torrent has fewer seeders than the admin's `min_seeders_warn`
   * (FR-A16, M20): the row says "Few seeders (2)" and offers the show pin
   * (FR-T8), because a thin swarm may not be there to fetch it again after
   * the files are deleted. Optional on the wire so a payload from before M20
   * parses as no warning.
   */
  few_seeders?: boolean
  /**
   * That live torrent's seeders — Nyaa's count on a first fetch, the
   * tracker's once the client has scraped — or null with no live torrent.
   */
  seeders?: number | null
  /**
   * Its season pack waits for a person's file pick (M21, FR-A4): the row
   * links to the Review page's season-pack section. Optional on the wire so
   * an older payload parses as no pick.
   */
  awaiting_pick?: boolean
}

/**
 * Where the server's small copy of an episode stands (FR-P6, FR-S9) — what
 * `POST`/`GET /api/episodes/{id}/offline` answer and the Show payload carries.
 *
 * `unavailable`: the source is gone and no copy exists, so the device takes
 * the full-size file (`download_url`) instead.
 */
export type OfflineCopyState =
  'none' | 'queued' | 'preparing' | 'available' | 'failed' | 'unavailable'

export interface OfflineCopyOut {
  state: OfflineCopyState
  /** 0–1 while the server is making it; null when it has not said. */
  progress: number | null
  /** Bytes, once the copy exists. */
  size: number | null
  /** Where the copy downloads from (`/media/{id}/offline.mp4`), once `available`. */
  url: string | null
  /** RFC 6381, e.g. `avc1.640028` or `hvc1.1.6.L93.B0`; for the device's codec check. */
  codecs: string | null
  /**
   * The copy's SHA-256, hex, once it exists (M20.4 E): a download that
   * differs is fetched again. Optional on the wire for an older server.
   */
  sha256?: string | null
}

/**
 * A sequel / prequel / side story of the show being viewed.
 *
 * `id` is Arc's own id and is **null** until Arc has a row for the related
 * show — which is the common case, since a relation is a title nobody has
 * necessarily opened yet. Only a relation with an id can be linked to; the
 * external ids are carried for display and for a future "add this".
 */
export interface AnimeRelation {
  id: number | null
  anilist_id: number | null
  mal_id: number | null
  relation_type: string
  title: AnimeTitle
  format: string | null
  /**
   * Arc's own id for the related show, when the catalogue has it cached
   * (M15). The same thing `id` names, under the name the server settled on;
   * both are null for a title nothing has pulled in yet, and either one being
   * present is what makes the card a link.
   */
  anime_id?: number | null
  /**
   * Enough of the related show to draw a card with (M15): its artwork and the
   * three facts under it. All optional and all null when the show is not
   * cached locally — a franchise rail of placeholders is the honest answer,
   * not a reason to hide the rail.
   */
  cover_url?: string | null
  cover_large_url?: string | null
  episodes?: number | null
  season_year?: number | null
}

export interface NextAiring {
  episode: number
  at: string
}

/** The viewer's state for one show; `anime_id` is always sent. */
export interface ListEntry {
  anime_id: number
  status: ListStatus
  progress: number
  score: number | null
  updated_at: string
  /**
   * When the viewer first touched this show in Arc, or null (spec §4.2 FR-A9).
   * Optional on the wire so a client ahead of its server reads "not stated"
   * rather than crashing.
   */
  activated_at?: string | null
  /**
   * Whether this entry is fetching nothing: it came from a MyAnimeList import,
   * nobody has touched the show here, and the show is not airing (FR-A9).
   * Derived by the server, because the airing half of it changes on its own.
   * Absent reads as `false`, which is what a server that does not say means.
   */
  dormant?: boolean
  /**
   * Whether the per-user slot cap is holding this show back (spec §4.2
   * FR-A10): the viewer has something to fetch here and K of their shows are
   * already fetching. Derived by the server, like `dormant`, and — like
   * `mal_sync` below — carried **only on a show page**, which is the one place
   * the note is rendered. Absent reads as `false`.
   */
  waiting?: boolean
  /**
   * Why it is waiting, when it is: `'slot'` (K of the viewer's shows are
   * already fetching), `'paused'` (an admin stopped acquisition) or `'held'`
   * (the server is below its free-space floor, FR-T6). Absent when the show is
   * not waiting. The note needs it because "Arc starts this one when one of
   * them finishes" is a promise the last two would make false.
   */
  waiting_reason?: 'slot' | 'paused' | 'held' | null
  /**
   * How many of the viewer's shows are fetching right now, and K. The two
   * numbers the waiting note says out loud; they are here rather than on the
   * admin status endpoint because that one needs the role and a waiting user
   * may not have it. Absent, or 0, means the response did not say.
   */
  fetching_count?: number
  slot_cap?: number
  /**
   * How this entry stands with MyAnimeList (spec §4.7 FR-M6). Optional
   * because only the show page's `list_entry` carries it — the aggregates
   * (`/api/list`, home, schedule) answer a different question and leave it
   * out, and a badge that is absent must read as "nothing to say", not as
   * "synced".
   */
  mal_sync?: MalSync | null
}

export interface MyListItem {
  anime: AnimeSummary
  entry: ListEntry
}

/**
 * `GET /api/anime/{id}`. On a card `episodes` is AniList's total count; on the
 * show page it is the per-episode rows, and the count comes back as
 * `episode_count`.
 */
/** One row of the show page's "Made by" block (M15), studio first. */
export interface AnimeCredit {
  role: string
  name: string
}

/**
 * One of the viewer's open demands (FR-A14, M21): the show page's
 * `demand.open` and the `demand_cap` refusal both list these, each linking
 * to its episode.
 */
export interface OpenDemand {
  episode_id: number
  anime_id: number
  /** The show's title. */
  title: string
  number: number
}

/** A refusal a press of play would get now: the demand's own code and sentence. */
export interface DemandRefusalInfo {
  /** `demand_cap`, `acquisition_paused` or `storage_held`. */
  code: string
  message: string
}

/**
 * `AnimeDetail.demand` (FR-A14, M21): the viewer's open demands (any show),
 * the admin's `demand_max_open` (0 = no cap), and the one refusal a click on
 * this page would get right now, or null. The cap applies to a row not
 * already demanded; the paused and held refusals only to a row that still
 * has to be fetched. A 409 from the demand itself is still the truth.
 */
export interface ShowDemand {
  open: OpenDemand[]
  max: number
  refusal: DemandRefusalInfo | null
}

/**
 * `AnimeDetail.keep` (FR-A17, M22): the viewer's open keeps (any show), the
 * admin's `keep_max_open` (0 = no cap) and the refusal a Download press on a
 * not-ready row would get now, or null. The `POST …/keep`'s own 409 is still
 * the truth.
 */
export interface ShowKeep {
  open: OpenDemand[]
  max: number
  refusal: DemandRefusalInfo | null
}

/**
 * The viewer's open rewatch pass on a show (FR-W7, M21): what the badge
 * reads, "Rewatching · ep `position` / `total`". `PUT
 * /api/anime/{id}/rewatch` answers it too.
 */
export interface Rewatch {
  started_at: string
  /** The highest episode number finished in the pass; 0 at the start. */
  position: number
  /** How many episodes have been finished in the pass. */
  finished_in_pass: number
  /** The number whose finish ends the pass. */
  total: number
}

export interface AnimeDetail extends Omit<AnimeSummary, 'episodes'> {
  episodes: EpisodeOut[]
  episode_count: number | null
  synopsis: string | null
  genres: string[]
  studio: string | null
  /**
   * Studio, director, composer and the rest, in the order the server sends
   * them. Optional and often short — MAL publishes no staff — so a reader
   * renders what arrives rather than expecting six rows.
   */
  credits?: AnimeCredit[]
  banner_url: string | null
  /** TMDB's 16:9 backdrop, or null. What the show page's hero prefers. */
  backdrop_url: string | null
  /**
   * Whether the offline cross-id map can reach this show on TMDB at all
   * (§5.8). Not a promise of pictures: it is what separates "the stills are on
   * their way" — opening the page queues the enrichment — from "there are none
   * to come", which is the only honest thing the episode list can say about a
   * row of striped placeholders. Optional on the wire, and an answer that does
   * not carry it makes neither claim: the page does not poll and says nothing.
   */
  tmdb_mapped?: boolean
  next_airing: NextAiring | null
  relations: AnimeRelation[]
  list_entry: ListEntry | null
  /**
   * Always null since M21: "Try episode 1" (FR-A8) was folded into play on
   * any episode (owner, 2026-11-03). Kept on the wire for one release.
   */
  sample?: null
  /**
   * Where the viewer stands with play on demand (FR-A14, M21). Optional on
   * the wire so an older payload parses as "no refusal".
   */
  demand?: ShowDemand
  /** Where the viewer stands with Download on a not-ready episode (FR-A17, M22). */
  keep?: ShowKeep
  /** The viewer's open rewatch pass on this show, or null (FR-W7, M21). */
  rewatch?: Rewatch | null
  /**
   * This show's per-show release-rule override (FR-A3), **for an admin only**:
   * null for everybody else and for a show that follows the global rules. It
   * rides on the show payload rather than a route of its own so that the page
   * that edits it (M16) makes no extra request. Optional on the wire, and an
   * answer without it is an answer with no override.
   */
  override?: RuleOverride | null
  /**
   * The viewer's active trip on this show (FR-A12, M19), or null. Optional on
   * the wire so a cached payload from before M19 parses.
   */
  trip?: Trip | null
  /**
   * The server's trip rules the client needs (M19): `max_episodes` is the
   * admin's `trip_max_episodes`; `copy_estimate_bytes` the server's estimate
   * of one copy (owner, 2026-10-28), for the trip card's room check. Optional
   * on the wire for an older payload.
   */
  trip_limits?: { max_episodes: number; copy_estimate_bytes?: number } | null
  /**
   * Whether the viewer has pinned this show: "Keep files" (FR-T8, M20). The
   * sweep keeps a show's files after watching if *anyone* has pinned it.
   * Optional on the wire so a payload from before M20 parses as unpinned.
   */
  pinned?: boolean
}

/**
 * One show's group/resolution override, as both payloads that carry it spell
 * it: `GET /api/anime/{id}` above (admins only) and `GET /api/settings`'s
 * `overrides` list. `title` is `""` for an override whose show is gone.
 */
export interface RuleOverride {
  anime_id: number
  title: string
  preferred_groups: string[] | null
  resolution: string | null
}

export interface SetListEntryInput {
  animeId: number
  status?: ListStatus
  progress?: number
  score?: number | null
}

/** Trip phases the server has finished with (the rest are still moving on the server). */
const TRIP_RESTING: ReadonlySet<string> = new Set([
  'available',
  'delivered',
  'expired',
  'unavailable',
])

export const ANIME_QUERY_KEY = 'anime'
export const LIST_QUERY_KEY = 'list'

export function animeQueryKey(id: number): readonly [string, number] {
  return [ANIME_QUERY_KEY, id]
}

export function animeSearchQueryKey(
  q: string,
  page: number,
): readonly [string, string, string, number] {
  return [ANIME_QUERY_KEY, 'search', q, page]
}

export function listQueryKey(status?: ListStatus): readonly [string, string] {
  return [LIST_QUERY_KEY, status ?? 'all']
}

/**
 * "TV · 28 eps · 2023" — the muted line under a title, wherever a show is
 * shown as a card. Parts the catalogue does not know are dropped rather than
 * left blank, so a sparse record gets a short line or none at all.
 */
export function summaryLine(anime: AnimeSummary): string {
  const parts: string[] = []
  if (anime.format !== null) parts.push(anime.format)
  if (anime.episodes !== null) parts.push(`${String(anime.episodes)} eps`)
  if (anime.season_year !== null) parts.push(String(anime.season_year))
  return parts.join(' · ')
}

/**
 * The biggest key visual the catalogue has for a show (M15).
 *
 * AniList's large cover where there is one, the small one otherwise: a row
 * filled from MAL carries only a 230 px picture, which is soft at card size
 * but is still the show's own artwork, and the placeholder is worse.
 */
export function keyVisual(
  anime: Pick<AnimeSummary, 'cover_url' | 'cover_large_url'>,
): string | null {
  return anime.cover_large_url ?? anime.cover_url
}

/** A string field that is present and not empty, or null. */
function art(url: string | null | undefined): string | null {
  return url === null || url === undefined || url === '' ? null : url
}

/**
 * 16:9 — the shape every TMDB backdrop is, which is the one thing a frame
 * would otherwise have to load the picture to find out.
 */
const BACKDROP_ASPECT = 16 / 9

/** A show's wide art and, when the column says so, the shape it is. */
export interface HeroArt {
  /** The art a 21:9 or 16:9 frame is filled with, or null. */
  url: string | null
  /**
   * `16/9` for a TMDB backdrop; null for an AniList banner, whose shape only
   * the browser can report (a ~1900×400 strip, but the column is not a
   * promise). A frame given null measures the art and washes while it waits.
   */
  aspect: number | null
}

/**
 * The show's wide art and its shape, or null — never a poster in its place.
 *
 * The one piece of art wide enough to fill a hero frame at its own size,
 * where `cover_url` is a 230–425 px picture that only looks like artwork until
 * something stretches it. A record filled from MAL has neither, which is what
 * the poster hero in `HeroFrame` exists for (owner, 2026-09-11).
 *
 * TMDB's `backdrop_url` first, then AniList's `banner_url` (owner,
 * 2026-09-13). The order is the whole point: a banner is a 1900×400 strip —
 * 4.75:1 — and both wide frames measure what they are given and refuse
 * anything that shape, so a show that has only a banner renders the
 * blurred-poster wash no matter what this returns. A backdrop is 16:9 and
 * fills. The fallback stays because a row the TMDB enrichment has not reached
 * (or a deployment with no key) may still have a banner narrow enough to pass
 * the frames' own test, and that is their call to make, not this function's.
 *
 * The ratio travels with the url because the column is the only place that
 * knowledge exists: by the time a frame holds the string, "16:9 backdrop" and
 * "4.75:1 strip" are two urls that look alike, and measuring is what made
 * every rotation of Watch Now's carousel flash the wash first (owner,
 * 2026-09-13, Safari, production).
 */
export function heroArt(anime: Pick<AnimeSummary, 'banner_url' | 'backdrop_url'>): HeroArt {
  const backdrop = art(anime.backdrop_url)
  if (backdrop !== null) return { url: backdrop, aspect: BACKDROP_ASPECT }
  return { url: art(anime.banner_url), aspect: null }
}

/**
 * TMDB's 16:9 backdrop alone — never AniList's banner in its place.
 *
 * What an episode row falls back to when the episode has no still of its own
 * (owner, 2026-09-17): a backdrop is 16:9 by construction, so it fills a
 * still's frame without being measured and without the wash a frame of unknown
 * shape has to hold. A banner deliberately does not qualify here, where
 * {@link heroArt} would offer one: a 4.75:1 strip in a 152 px row is a 3× zoom
 * of a sliver, and the row has the poster to fall back to instead.
 */
export function backdropArt(anime: Pick<AnimeSummary, 'backdrop_url'>): string | null {
  return art(anime.backdrop_url)
}

/** {@link heroArt} without its shape, for a caller that only draws the url. */
export function bannerArt(anime: Pick<AnimeSummary, 'banner_url' | 'backdrop_url'>): string | null {
  return heroArt(anime).url
}

/** True when a show has art a 21:9 frame can be filled with honestly. */
export function hasBanner(anime: Pick<AnimeSummary, 'banner_url' | 'backdrop_url'>): boolean {
  return bannerArt(anime) !== null
}

/** Below this a title match is meaningless and the server answers 422. */
export const MIN_SEARCH_LENGTH = 2

export function isSearchable(q: string): boolean {
  return q.trim().length >= MIN_SEARCH_LENGTH
}

/** A message a person can act on when a list write fails. */
export function listErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return 'Could not reach the server.'
  switch (error.status) {
    case 404:
      // DELETE /api/list/{id} answers 404 when there is no entry to remove.
      return 'Not on your list.'
    case 422:
      return errorDetail(error) ?? 'That change was rejected.'
    case 429:
      return 'Too many changes at once — try again shortly.'
    default:
      return 'Could not save that change. Try again.'
  }
}

/**
 * The server answers 502 only when *both* catalogue sources are down (FR-C6),
 * so it is worth saying so: it is an outage to wait out, not a query to retype.
 */
export const CATALOGUE_UNAVAILABLE_MESSAGE =
  'The catalogue is unavailable right now. Try again in a few minutes.'

export function catalogErrorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError && error.status === 502
    ? CATALOGUE_UNAVAILABLE_MESSAGE
    : fallback
}

/** Public catalogue pages for a show, for the ids the server knows (FR-C6). */
export function anilistUrl(anilistId: number): string {
  return `https://anilist.co/anime/${String(anilistId)}`
}

export function malUrl(malId: number): string {
  return `https://myanimelist.net/anime/${String(malId)}`
}

const EPISODE_STATE_LABELS: Record<string, string> = {
  not_wanted: 'Not wanted',
  wanted: 'Wanted',
  searching: 'Searching',
  downloading: 'Downloading',
  downloaded: 'Downloaded',
  matching: 'Matching',
  review: 'Review',
  matched: 'Matched',
  preparing: 'Preparing',
  ready: 'Ready',
  failed: 'Failed',
  unavailable: 'Unavailable',
  deleted: 'Deleted',
}

/** Unknown states are shown verbatim rather than hidden. */
export function episodeStateLabel(state: string): string {
  return EPISODE_STATE_LABELS[state] ?? state.replace(/_/g, ' ')
}

const READY = 'text-[var(--arc-ok)] border-[var(--arc-ok)]/40 bg-[var(--arc-ok)]/10'
const BUSY = 'text-[var(--arc-focus)] border-[var(--arc-focus)]/40 bg-[var(--arc-focus)]/10'
const BAD = 'text-[var(--arc-error)] border-[var(--arc-error)]/40 bg-[var(--arc-error)]/10'
const ATTENTION = 'text-[var(--arc-warn)] border-[var(--arc-warn)]/40 bg-[var(--arc-warn)]/10'
const MUTED =
  'text-[var(--arc-text-muted)] border-[var(--arc-border)] bg-[var(--arc-surface-raised)]'

const EPISODE_STATE_CLASSES: Record<string, string> = {
  ready: READY,
  matched: READY,
  preparing: BUSY,
  downloading: BUSY,
  searching: BUSY,
  downloaded: BUSY,
  matching: BUSY,
  wanted: BUSY,
  failed: BAD,
  unavailable: BAD,
  review: ATTENTION,
  not_wanted: MUTED,
  deleted: MUTED,
}

/** Tailwind classes for a state badge; anything unknown reads as muted. */
export function episodeStateClass(state: string): string {
  return EPISODE_STATE_CLASSES[state] ?? MUTED
}

/**
 * The states in which the server is still working towards a playable file
 * (spec §6). While an episode sits in one of them the answer will change
 * without the viewer touching anything, which is what makes polling worth it.
 */
export const ACTIVE_EPISODE_STATES: readonly string[] = [
  'wanted',
  'searching',
  'downloading',
  'downloaded',
  'matching',
  'preparing',
]

/**
 * How often the show page re-asks while acquisition is in flight (FR-A7).
 * Slow enough to be cheap, fast enough that a progress bar looks alive.
 */
export const ACQUISITION_POLL_MS = 15_000

export function isEpisodeActive(state: string): boolean {
  return ACTIVE_EPISODE_STATES.includes(state)
}

/** True while at least one episode of a show is still on its way to `ready`. */
export function hasActiveEpisode(anime: AnimeDetail | undefined): boolean {
  return anime !== undefined && anime.episodes.some((episode) => isEpisodeActive(episode.state))
}

/**
 * How often the show page re-asks while episode stills are still on their way.
 * Faster than the acquisition poll because the wait is seconds, not minutes:
 * opening the page queues the show's TMDB enrichment (§5.8) and a worker takes
 * three requests to answer it.
 */
export const STILL_POLL_MS = 5_000

/**
 * How long it keeps asking. Six tries at five seconds — after half a minute
 * the pictures are not arriving from this page load, and the next open will
 * find whatever did land. A window rather than a counter because it is the
 * viewer's wait that is bounded, and because a show TMDB simply has no stills
 * for must not be polled for ever.
 */
export const STILL_POLL_WINDOW_MS = 30_000

/**
 * Whether a show has an aired episode whose still might yet arrive (§5.8).
 *
 * Both halves matter. Only *aired* episodes have a still to publish, and only
 * a show the id map reaches can gain one at all — polling an unmapped show
 * would be asking the server the same question six times knowing it cannot
 * answer. `tmdb_mapped` missing counts as "no claim", so nothing is polled on
 * the strength of an answer that never spoke about TMDB.
 */
export function awaitingStills(anime: AnimeDetail | undefined): boolean {
  if (anime === undefined || anime.tmdb_mapped !== true) return false
  return anime.episodes.some((episode) => episode.aired && (episode.still_url ?? null) === null)
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/**
 * How complete the work on an episode is, 0–1, or null when there is no bar to
 * draw. `downloaded` and `matching` are past the transfer, so they read full
 * whether or not the server still sends a number for them; a `downloading`
 * episode qBittorrent has not reported on yet — or a `preparing` one ffmpeg
 * has not — gets the badge alone rather than a bar stuck at zero.
 */
export function episodeProgress(episode: EpisodeOut): number | null {
  switch (episode.state) {
    case 'downloading':
      return episode.download_progress === null ? null : clampFraction(episode.download_progress)
    case 'downloaded':
    case 'matching':
      return 1
    case 'preparing':
      // The transcode is its own piece of work with its own percentage
      // (FR-P4), but it is the same bar: from the viewer's side one job runs
      // from "wanted" to "ready".
      return episode.prepare_progress === null ? null : clampFraction(episode.prepare_progress)
    default:
      return null
  }
}

/** `episodeProgress` as whole percent, for the bar and the text beside it. */
export function episodeProgressPercent(episode: EpisodeOut): number | null {
  const progress = episodeProgress(episode)
  return progress === null ? null : Math.round(progress * 100)
}

/** The reason an episode will not arrive, shown only where it applies (FR-A6). */
export function unavailableReason(episode: EpisodeOut): string | null {
  if (episode.state !== 'unavailable') return null
  const reason = episode.unavailable_reason
  return reason === null || reason === '' ? null : reason
}

/** The reason a transcode broke, shown only where it applies (FR-P4). */
export function failureReason(episode: EpisodeOut): string | null {
  if (episode.state !== 'failed') return null
  const reason = episode.failure_reason
  return reason === null || reason === '' ? null : reason
}

/**
 * A state that ended badly, with the word the badge already shows and the
 * explanation behind it. The two cases read the same to a viewer — the episode
 * is not coming and here is why — so they get the same affordance, and the
 * label keeps the note from saying "Failed" over an "Unavailable" badge.
 */
export interface EpisodeProblem {
  label: string
  reason: string
}

export function episodeProblem(episode: EpisodeOut): EpisodeProblem | null {
  const unavailable = unavailableReason(episode)
  if (unavailable !== null) return { label: 'Unavailable', reason: unavailable }
  const failure = failureReason(episode)
  return failure === null ? null : { label: 'Failed', reason: failure }
}

/**
 * What an episode served out of a season pack says in place of nothing
 * (FR-A11). Deliberately a phrase and not a badge: it explains a group name
 * that belongs to twenty-six episodes and a percentage that belongs to one.
 */
export const BATCH_HINT = 'from a batch'

/**
 * `[SubsPlease] · 1080p · 123 seeders` — whichever of the three the server
 * knows, in that order, with `from a batch` after them for a pack's file. A
 * release the parser got nothing out of falls back to its raw name, which
 * beats an empty line.
 */
export function releaseLine(release: EpisodeRelease): string {
  const parts: string[] = []
  if (release.group !== null && release.group !== '') parts.push(`[${release.group}]`)
  if (release.resolution !== null && release.resolution !== '') parts.push(release.resolution)
  if (release.seeders !== null) {
    parts.push(`${String(release.seeders)} seeder${release.seeders === 1 ? '' : 's'}`)
  }
  // Last, and quietly: it is the least important thing about the release and
  // the one a viewer needs to explain a percentage that is not the pack's.
  if (release.batch === true) parts.push(BATCH_HINT)
  return parts.length === 0 ? release.title : parts.join(' · ')
}

/**
 * `1080p · subs en · audio ja` — what the file a viewer is about to play
 * actually is (FR-P4). Height is the resolution people name; the exact pixel
 * dimensions and the duration are on the player, not in a table cell. A track
 * the source did not have is left out rather than shown as "none".
 */
export function renditionLine(rendition: EpisodeRendition): string {
  const parts: string[] = []
  if (rendition.height > 0) parts.push(`${String(rendition.height)}p`)
  if (rendition.subtitle_lang !== null && rendition.subtitle_lang !== '') {
    parts.push(`subs ${rendition.subtitle_lang}`)
  }
  if (rendition.audio_lang !== null && rendition.audio_lang !== '') {
    parts.push(`audio ${rendition.audio_lang}`)
  }
  return parts.join(' · ')
}

/**
 * The muted line under an episode's title: where the file came from, then what
 * it turned into. Both can be present — a ready episode still names its
 * release — so they join rather than replace one another, and an episode with
 * neither gets no line at all. The server only fills `rendition` once an
 * episode is `ready`, which is what keeps this from claiming a file exists.
 */
export function episodeDetailLine(episode: EpisodeOut): string | null {
  const parts: string[] = []
  if (episode.release !== null) parts.push(releaseLine(episode.release))
  if (episode.rendition !== null) {
    const rendition = renditionLine(episode.rendition)
    if (rendition !== '') parts.push(rendition)
  }
  return parts.length === 0 ? null : parts.join(' · ')
}

/** The states in which a search summary is worth reading (FR-A7). */
const SEARCHING_STATES: readonly string[] = ['wanted', 'searching']

/**
 * A clock time in the viewer's own zone, or the day and the time when it is
 * not today. "next try 23:26" is what somebody checks against their own
 * evening, so the time alone is right for today and misleading for tomorrow.
 *
 * 24-hour whatever the browser's locale prefers, because that is the clock
 * the rest of Arc writes: the schedule's own `air_time_local` is an `HH:MM`
 * string from the server, and one page saying 23:26 while another says
 * 11:26 PM is a difference with nothing behind it.
 */
function formatSearchTime(iso: string, tz?: string): string | null {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return null
  const time: Intl.DateTimeFormatOptions = {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }
  const day: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', ...time }
  const options = isToday(at, tz) ? time : day
  if (tz !== undefined && tz !== '') options.timeZone = tz
  try {
    return new Intl.DateTimeFormat(undefined, options).format(at)
  } catch {
    return new Intl.DateTimeFormat(undefined, { ...options, timeZone: undefined }).format(at)
  }
}

function isToday(at: Date, tz?: string): boolean {
  const options: Intl.DateTimeFormatOptions = { year: 'numeric', month: '2-digit', day: '2-digit' }
  const withZone = tz === undefined || tz === '' ? {} : { timeZone: tz }
  try {
    const format = new Intl.DateTimeFormat('en-CA', { ...options, ...withZone })
    return format.format(at) === format.format(new Date())
  } catch {
    const format = new Intl.DateTimeFormat('en-CA', options)
    return format.format(at) === format.format(new Date())
  }
}

/**
 * `6 forms, 0 results · next try 23:26` — what Arc has actually been doing
 * about an episode it has not found (FR-A7, 2026-09-14).
 *
 * Only while it is still looking: `wanted` and `searching` are the states in
 * which "it has said Searching all day, is it broken?" is the question, and
 * this is the answer — six queries asked, nothing at all came back, and the
 * next attempt is at 23:26. An `unavailable` row keeps its own reason instead
 * (`episodeProblem`), which is a sentence rather than a pair of counts.
 *
 * Null when the server sent nothing: an episode nobody has searched for yet
 * has nothing to report, and "0 forms, 0 results" would read as a failure.
 */
export function searchSummary(episode: EpisodeOut, tz?: string): string | null {
  const search = episode.search
  if (search === null || search === undefined) return null
  if (!SEARCHING_STATES.includes(episode.state)) return null
  const parts = [
    `${String(search.forms)} form${search.forms === 1 ? '' : 's'}`,
    `${String(search.results)} result${search.results === 1 ? '' : 's'}`,
  ]
  const line = parts.join(', ')
  const next = search.next_at === null ? null : formatSearchTime(search.next_at, tz)
  return next === null ? line : `${line} · next try ${next}`
}

/**
 * Weekday + date in the browser's locale, plus the time for anything still to
 * come (a past air date only needs the day; an upcoming one is a countdown a
 * person plans around). `tz` overrides the browser's zone — the user's own
 * timezone from `/api/auth/me`, per FR-C3.
 */
export function formatAirDate(iso: string | null | undefined, tz?: string): string {
  if (iso === null || iso === undefined || iso === '') return '—'
  const at = new Date(iso)
  const time = at.getTime()
  if (Number.isNaN(time)) return '—'

  const options: Intl.DateTimeFormatOptions = {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }
  if (time > Date.now()) {
    options.hour = 'numeric'
    options.minute = '2-digit'
  }
  if (tz !== undefined && tz !== '') options.timeZone = tz

  try {
    return new Intl.DateTimeFormat(undefined, options).format(at)
  } catch {
    // An invalid `tz` must not blank out the row.
    return new Intl.DateTimeFormat(undefined, { ...options, timeZone: undefined }).format(at)
  }
}

export function useAnimeSearch(q: string, page = 1): UseQueryResult<AnimeSearchResponse, Error> {
  const query = q.trim()

  return useQuery<AnimeSearchResponse, Error>({
    queryKey: animeSearchQueryKey(query, page),
    queryFn: () => {
      const params = new URLSearchParams({ q: query, page: String(page) })
      return apiFetch<AnimeSearchResponse>(`/api/anime/search?${params.toString()}`)
    },
    enabled: isSearchable(query),
    // Paging must not blank the grid between pages.
    placeholderData: keepPreviousData,
    // Every attempt costs the server an AniList call, and neither a rejected
    // query nor a failing upstream gets better by being asked again.
    retry: false,
  })
}

export function useAnime(id: number): UseQueryResult<AnimeDetail, Error> {
  // When this page was opened, for the still window below. Stamped in an
  // effect and read from the interval callback, which is the only place a
  // clock belongs: a hook body must be pure, and `Date.now()` is not. Keyed
  // on the id because moving from one show to another starts that show's wait
  // over — the client keeps this component mounted across the navigation —
  // and it is a ref rather than state because nothing renders from it.
  const openedAt = useRef<number | null>(null)
  useEffect(() => {
    openedAt.current = Date.now()
  }, [id])

  return useQuery<AnimeDetail, Error>({
    queryKey: animeQueryKey(id),
    // A show page once opened is kept for a launch with no network (FR-S9).
    queryFn: () =>
      withRemembered(animePayloadKey(id), () => apiFetch<AnimeDetail>(`/api/anime/${id}`)),
    enabled: Number.isInteger(id) && id > 0,
    retry: false,
    // Two reasons to re-ask, both on the server's clock rather than on
    // anything the viewer does; whichever wants the sooner answer wins, and
    // the page goes quiet when neither does.
    //
    // Acquisition advances while an episode is being fetched or prepared, so
    // the page follows it until they have all settled (FR-A7). And opening
    // the page queues the show's TMDB enrichment (§5.8), so for the first
    // half-minute it also watches for the episode stills that job lands —
    // which is what turns a page of striped placeholders into pictures
    // without a reload (owner, 2026-09-13).
    //
    // Reading `query.state.data` rather than closing over a render's copy
    // keeps the decision on the freshest answer, including the one that ends
    // polling.
    refetchInterval: (query) => {
      const intervals: number[] = []
      if (hasActiveEpisode(query.state.data)) intervals.push(ACQUISITION_POLL_MS)
      // A trip on this show whose episodes the server is still fetching or
      // making into copies (FR-A12): its panel follows them the same way.
      if (
        query.state.data?.trip?.episodes.some((episode) => !TRIP_RESTING.has(episode.phase)) ===
        true
      ) {
        intervals.push(ACQUISITION_POLL_MS)
      }
      if (
        awaitingStills(query.state.data) &&
        openedAt.current !== null &&
        Date.now() - openedAt.current < STILL_POLL_WINDOW_MS
      ) {
        intervals.push(STILL_POLL_MS)
      }
      return intervals.length === 0 ? false : Math.min(...intervals)
    },
  })
}

export function useMyList(status?: ListStatus): UseQueryResult<MyListItem[], Error> {
  return useQuery<MyListItem[], Error>({
    queryKey: listQueryKey(status),
    queryFn: () => {
      const suffix = status === undefined ? '' : `?status=${encodeURIComponent(status)}`
      return apiFetch<MyListItem[]>(`/api/list${suffix}`)
    },
  })
}

/** The same summary carrying a new list status; identity is kept when it can be. */
function withStatus(anime: AnimeSummary, status: ListStatus | null): AnimeSummary {
  return anime.list_status === status ? anime : { ...anime, list_status: status }
}

/**
 * The schedule grid. A row's own `list_status` drives its select and
 * `following` drives its accent edge, so the two have to move together — a row
 * showing "Watching" without the edge would read as a bug for the second the
 * refetch takes.
 */
function applyToSchedule(client: QueryClient, animeId: number, status: ListStatus | null): void {
  const following = isFollowing(status)

  function patch(entry: ScheduleEntry): ScheduleEntry {
    if (entry.anime.id !== animeId) return entry
    return { ...entry, anime: withStatus(entry.anime, status), list_status: status, following }
  }

  function holds(entries: ScheduleEntry[]): boolean {
    return entries.some((entry) => entry.anime.id === animeId)
  }

  client.setQueriesData<SchedulePage>({ queryKey: [SCHEDULE_QUERY_KEY] }, (current) => {
    if (current === undefined) return current
    // A season this show does not air in is left alone, object identity and all.
    if (
      !current.days.some((day) => holds(day.entries)) &&
      !holds(current.unscheduled) &&
      !holds(current.ended)
    ) {
      return current
    }
    return {
      ...current,
      days: current.days.map((day) =>
        holds(day.entries) ? { ...day, entries: day.entries.map(patch) } : day,
      ),
      unscheduled: holds(current.unscheduled)
        ? current.unscheduled.map(patch)
        : current.unscheduled,
      ended: holds(current.ended) ? current.ended.map(patch) : current.ended,
    }
  })
}

/**
 * The home dashboard. "Behind on" is a list of *followed* shows, so a show
 * taken off the list, dropped or completed leaves it immediately rather than
 * sitting there with a status that contradicts the section it is in.
 */
function applyToHome(client: QueryClient, animeId: number, status: ListStatus | null): void {
  const followed = isFollowing(status) ? status : null

  client.setQueriesData<HomePage>({ queryKey: [HOME_QUERY_KEY] }, (current) => {
    if (current === undefined) return current
    const inBehind = current.behind.some((item) => item.anime.id === animeId)
    const inWeek = current.new_this_week.some((item) => item.anime.id === animeId)
    if (!inBehind && !inWeek) return current

    return {
      ...current,
      behind:
        followed === null
          ? current.behind.filter((item) => item.anime.id !== animeId)
          : current.behind.map((item) =>
              item.anime.id === animeId
                ? {
                    ...item,
                    anime: withStatus(item.anime, followed),
                    entry: { ...item.entry, status: followed },
                  }
                : item,
            ),
      new_this_week: inWeek
        ? current.new_this_week.map((item) =>
            item.anime.id === animeId ? { ...item, anime: withStatus(item.anime, status) } : item,
          )
        : current.new_this_week,
    }
  })
}

/**
 * The recommendations page. Its picks are a stored snapshot the server will
 * not recompute (spec §4.8 FR-R5), so there is no refetch to bridge to here:
 * the patch *is* the answer, and without it the add-to-planned select on a
 * pick would snap back the moment anything re-rendered.
 */
function applyToRecs(client: QueryClient, animeId: number, status: ListStatus | null): void {
  client.setQueriesData<RecsPage>({ queryKey: [RECS_QUERY_KEY] }, (current) => {
    if (current === undefined || current.run === null) return current
    const { run } = current
    const continuations = run.continuations ?? []

    const inPicks = run.picks.some((pick) => pick.anime.id === animeId)
    const inContinuations = continuations.some((entry) => entry.anime.id === animeId)
    if (!inPicks && !inContinuations) return current

    return {
      ...current,
      run: {
        ...run,
        picks: inPicks
          ? run.picks.map((pick) =>
              pick.anime.id === animeId ? { ...pick, anime: withStatus(pick.anime, status) } : pick,
            )
          : run.picks,
        // Only rewritten when there is something to rewrite: a run stored
        // before continuations existed must not grow an empty array here.
        ...(inContinuations
          ? {
              continuations: continuations.map((entry) =>
                entry.anime.id === animeId
                  ? { ...entry, anime: withStatus(entry.anime, status) }
                  : entry,
              ),
            }
          : {}),
      },
    }
  })
}

/** Patch every cached view of this anime so the UI never shows a stale status. */
function applyListStatus(client: QueryClient, animeId: number, entry: ListEntry | null): void {
  client.setQueryData<AnimeDetail>(animeQueryKey(animeId), (current) => {
    if (current === undefined) return current
    // A PUT answers the entry without the show-page-only fields (`mal_sync`,
    // the slot view): the server computes those for `GET /api/anime/{id}`
    // alone and sends null/absent elsewhere. Keep what the page already knows
    // rather than letting a null overwrite it — the refetch that follows
    // replaces the whole thing a moment later.
    const previous = current.list_entry
    const merged: ListEntry | null =
      entry === null
        ? null
        : {
            ...previous,
            ...entry,
            mal_sync: entry.mal_sync ?? previous?.mal_sync,
          }
    return { ...current, list_entry: merged, list_status: entry?.status ?? null }
  })

  client.setQueriesData<AnimeSearchResponse>(
    { queryKey: [ANIME_QUERY_KEY, 'search'] },
    (current) => {
      if (current === undefined) return current
      if (!current.results.some((anime) => anime.id === animeId)) return current
      return {
        ...current,
        results: current.results.map((anime) =>
          anime.id === animeId ? { ...anime, list_status: entry?.status ?? null } : anime,
        ),
      }
    },
  )

  // Following a show changes its highlight on the schedule and can add or
  // remove a "behind on" card (roadmap M4). Both are server-computed, so the
  // patch below is only good enough to bridge the refetch that follows it.
  applyToSchedule(client, animeId, entry?.status ?? null)
  applyToHome(client, animeId, entry?.status ?? null)
  applyToRecs(client, animeId, entry?.status ?? null)

  void client.invalidateQueries({ queryKey: [LIST_QUERY_KEY] })
  void client.invalidateQueries({ queryKey: [ANIME_QUERY_KEY, 'search'] })
  void client.invalidateQueries({ queryKey: [SCHEDULE_QUERY_KEY] })
  void client.invalidateQueries({ queryKey: [HOME_QUERY_KEY] })
}

export function useSetListEntry(): UseMutationResult<ListEntry, Error, SetListEntryInput> {
  const client = useQueryClient()

  return useMutation<ListEntry, Error, SetListEntryInput>({
    mutationFn: ({ animeId, ...body }) =>
      apiFetch<ListEntry>(`/api/list/${animeId}`, {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    onSuccess: (entry, { animeId }) => {
      applyListStatus(client, animeId, entry)
    },
  })
}

export interface RetryTranscodeInput {
  /** The show whose page is on screen; what the refetch is keyed on. */
  animeId: number
  episodeId: number
  /** Re-encode an episode that is already `ready`, rather than retry a failure. */
  force?: boolean
}

/**
 * Put a failed episode back through the transcoder (spec §4.4 FR-P4, admin
 * only). The server answers 202 and does the work in a job, so there is
 * nothing in the response worth reading: the episode goes back to `preparing`
 * and the show page's own poll (FR-A7) carries it from there. Invalidating the
 * detail query is what starts that poll again, since a page of settled
 * episodes has stopped asking.
 */
export function useRetryTranscode(): UseMutationResult<null, Error, RetryTranscodeInput> {
  const client = useQueryClient()

  return useMutation<null, Error, RetryTranscodeInput>({
    mutationFn: ({ episodeId, force }) => {
      const suffix = force === true ? '?force=true' : ''
      return apiFetch<null>(`/api/episodes/${episodeId}/transcode${suffix}`, { method: 'POST' })
    },
    onSuccess: (_result, { animeId }) => {
      void client.invalidateQueries({ queryKey: animeQueryKey(animeId) })
    },
  })
}

/** The sentence for a failed rewatch switch: the server's 409, else a generic one. */
export function rewatchErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return 'Could not reach the server.'
  return errorDetail(error) ?? 'Could not change rewatch. Try again.'
}

/**
 * Turn rewatch mode on or off for a show (FR-W7, M21): `PUT` answers the
 * pass, `DELETE` answers 204; both idempotent. The cached show is patched
 * from the answer and then refetched, with the home page, whose shelves
 * read a show in a pass by the pass.
 */
export function useRewatch(animeId: number): UseMutationResult<Rewatch | null, Error, boolean> {
  const client = useQueryClient()

  return useMutation<Rewatch | null, Error, boolean>({
    mutationFn: async (on) => {
      const path = `/api/anime/${String(animeId)}/rewatch`
      if (on) return apiFetch<Rewatch>(path, { method: 'PUT' })
      await apiFetch<null>(path, { method: 'DELETE' })
      return null
    },
    onSuccess: (rewatch) => {
      client.setQueryData<AnimeDetail>(animeQueryKey(animeId), (current) =>
        current === undefined ? current : { ...current, rewatch },
      )
      void client.invalidateQueries({ queryKey: animeQueryKey(animeId) })
      void client.invalidateQueries({ queryKey: [HOME_QUERY_KEY] })
    },
  })
}

/**
 * Pin or unpin a show: "Keep files" (FR-T8). `PUT`/`DELETE
 * /api/anime/{id}/pin`, both idempotent and answering 204. The cached show is
 * patched on success so the toggle flips without waiting for a refetch.
 */
export function useSetPinned(animeId: number): UseMutationResult<null, Error, boolean> {
  const client = useQueryClient()

  return useMutation<null, Error, boolean>({
    mutationFn: (pinned) =>
      apiFetch<null>(`/api/anime/${String(animeId)}/pin`, {
        method: pinned ? 'PUT' : 'DELETE',
      }),
    onSuccess: (_result, pinned) => {
      client.setQueryData<AnimeDetail>(animeQueryKey(animeId), (current) =>
        current === undefined ? current : { ...current, pinned },
      )
    },
  })
}

export function useRemoveListEntry(): UseMutationResult<null, Error, number> {
  const client = useQueryClient()

  return useMutation<null, Error, number>({
    mutationFn: (animeId) => apiFetch<null>(`/api/list/${animeId}`, { method: 'DELETE' }),
    onSuccess: (_result, animeId) => {
      applyListStatus(client, animeId, null)
    },
  })
}
