/**
 * Airing this week (FR-W1 as amended in M22): the viewer's appointments for
 * today and the six days after it, each with one availability chip.
 *
 * Pure, so the two rules that matter — which broadcasts are appointments, and
 * what a row may say about its episode — are testable without a DOM.
 */

import type { AnimeSummary } from '@/lib/anime'
import {
  todayInTimezone,
  weekdayInTimezone,
  WEEKDAY_CODES,
  WEEKDAY_LABELS,
  type HomePage,
  type ScheduleDay,
  type SchedulePage,
} from '@/lib/schedule'
import { episodeKey } from '@/pages/home/episodes'

/** Enough rows to cover a week without turning into a schedule. */
export const THIS_WEEK_LIMIT = 12

/**
 * What a row says about its episode: availability, and nothing about how Arc
 * is getting it (decision 5, FR-W1 as amended in M22). Never searching,
 * downloading, seeders or a percentage — that is the Arriving now panel's job
 * and the show page's.
 *
 * - `watched` — the viewer has watched the episode the row names (FR-W5);
 * - `ready` — Arc holds a playable file for it;
 * - `arriving` — it is on its way to this viewer;
 * - `airs` — it has not aired yet: "Airs Fri 18:00".
 *
 * `null` is the honest remainder: an episode that has aired and is neither
 * here nor on its way says nothing rather than something untrue.
 */
export type Availability = 'watched' | 'ready' | 'arriving' | 'airs' | null

/** One broadcast the viewer keeps an appointment with. */
export interface Appointment {
  anime: AnimeSummary
  weekday: number
  /** "20:00", or "—" when the slot is unknown. */
  time: string
  /** The episode the slot names, or null for "the next one". */
  number: number | null
  /**
   * True once the viewer has watched the episode this row names (FR-W5).
   * Always false for a broadcast that has not happened yet — the server sends
   * null for those, and null is not a tick.
   */
  watched: boolean
  /** The server answered null: nothing has aired for this slot yet. */
  upcoming: boolean
  tonight: boolean
}

/**
 * The week ahead — today and the six dates after it, from the schedule's
 * dated days: the list is read top to bottom as "tonight, then tomorrow", so
 * a Thursday viewer does not scroll past Monday to find it, and a day already
 * gone this week is not an appointment.
 *
 * The watched tick is `entry.watched`, which the server answers **about the
 * episode the row names** and leaves null for one that has not aired. The
 * page used to look the tick up by show in `new_this_week` — the newest aired
 * episode of that show, whichever episode the row happened to be about — so
 * Friday's slot read "Episode 23 ✓ Watched" on a list standing at 22 (owner,
 * 2026-09-17, from production). Nobody has watched a broadcast that has not
 * happened.
 */
export function appointments(schedule: SchedulePage, timezone: string): Appointment[] {
  const today = weekdayInTimezone(timezone)
  const todayDate = todayInTimezone(timezone)
  const dated = schedule.days.length > 0 && schedule.days.every((day) => day.date !== null)

  // The current season's days are dated, Monday of this week to six days past
  // today (owner, 2026-10-04). The list is appointments, so it takes today
  // and the six dates after it, in date order — never this week's days that
  // have already gone, whose slots name episodes that aired.
  let days: ScheduleDay[]
  if (dated && todayDate !== null) {
    days = schedule.days
      .filter((day) => day.date !== null && day.date >= todayDate)
      .sort((left, right) => (left.date ?? '').localeCompare(right.date ?? ''))
  } else {
    // An undated week (or a zone Intl cannot read): by weekday from today,
    // wrapping. -1 means the weekday did not resolve; the week then starts on
    // Monday and nothing is "tonight", which is the honest fallback.
    const start = today < 0 ? 0 : today
    days = WEEKDAY_LABELS.map((_, index) => (start + index) % 7).flatMap((weekday) =>
      schedule.days.filter((day) => day.weekday === weekday).slice(0, 1),
    )
  }

  const rows: Appointment[] = []
  for (const day of days) {
    const tonight = dated && todayDate !== null ? day.date === todayDate : day.weekday === today
    for (const entry of day.entries) {
      if (!entry.following) continue
      rows.push({
        anime: entry.anime,
        weekday: day.weekday,
        time: entry.air_time_local ?? '—',
        number: entry.next_episode,
        tonight,
        watched: entry.watched === true,
        upcoming: entry.watched === null,
      })
    }
  }
  return rows.slice(0, THIS_WEEK_LIMIT)
}

/**
 * What Home already knows about the viewer's episodes, by show and number:
 * which are ready and which are on their way. Read off the payload Home
 * already has — the two episode shelves, the week's episodes and the arriving
 * list — so the chips cost no request.
 */
export interface Holdings {
  ready: ReadonlySet<string>
  arriving: ReadonlySet<string>
}

export function holdings(home: HomePage | undefined): Holdings {
  const ready = new Set<string>()
  const arriving = new Set<string>()
  if (home === undefined) return { ready, arriving }

  const episodes = [...home.continue_watching, ...home.ready_to_watch, ...home.new_this_week]
  for (const { anime, episode } of episodes) {
    if (episode.state === 'ready') ready.add(episodeKey(anime.id, episode.number))
  }
  for (const entry of home.arriving ?? []) {
    // Every phase reads "Arriving" here; which one it is is the panel's to say.
    arriving.add(episodeKey(entry.anime.id, entry.episode.number))
  }
  return { ready, arriving }
}

/** The one availability a row carries; see {@link Availability}. */
export function availability(row: Appointment, held: Holdings): Availability {
  if (row.watched) return 'watched'
  if (row.number !== null) {
    const key = episodeKey(row.anime.id, row.number)
    if (held.ready.has(key)) return 'ready'
    if (held.arriving.has(key)) return 'arriving'
  }
  return row.upcoming ? 'airs' : null
}

/** "Airs Fri 18:00" — the day short, in the viewer's timezone, as the slot is. */
export function airsText(row: Appointment): string {
  const day = WEEKDAY_CODES[row.weekday] ?? ''
  return row.time === '—' ? `Airs ${day}` : `Airs ${day} ${row.time}`
}
