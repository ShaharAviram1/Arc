/**
 * The episodes Home offers to play (FR-W1): the shape both episode rails and
 * the next-episode hero read, and the few facts about one that more than one
 * of them states. Pure, so the rules have no DOM in them.
 */

import type { AnimeSummary, EpisodeOut } from '@/lib/anime'
import type { WatchState } from '@/lib/playback'
import type { HomePage } from '@/lib/schedule'

/** Where you stopped, then the first thing that is ready. Eight is a shelf. */
export const SHELF_LIMIT = 8

/**
 * One episode the viewer can press play on right now: either one they are part
 * way through, or one that is ready and unstarted. `position` is null for the
 * second kind, which is what a card reads to decide between "Resume" and
 * "Play" — an unstarted episode has no progress bar and no clock, and
 * inventing a 0 % bar for it would read as "you stopped here".
 */
export interface EpisodeItem {
  anime: AnimeSummary
  episode: EpisodeOut
  position: number | null
  duration: number | null
  /** Resumable only from the trip copy on the viewer's device (FR-A12). */
  onDevice: boolean
  /** The show is in an open rewatch pass (FR-W7): the card says "Rewatch". */
  inRewatch: boolean
}

/** What the viewer started and has not finished, newest first (FR-W1). */
export function continueWatching(home: HomePage): EpisodeItem[] {
  return home.continue_watching.slice(0, SHELF_LIMIT).map((entry) => ({
    anime: entry.anime,
    episode: entry.episode,
    position: entry.position_s,
    duration: entry.duration_s,
    onDevice: entry.on_device,
    inRewatch: entry.in_rewatch === true,
  }))
}

/**
 * Episodes Arc holds a file for that the viewer has not started (FR-W1).
 *
 * The server decides the whole shelf — ready, on a followed show, unstarted
 * and unwatched, newest file first — and this only cuts it to a shelf's worth.
 * It used to be a filter over `new_this_week`, which meant the shelf quietly
 * also required the episode to have been broadcast in the last seven days: a
 * ready episode of a show that finished airing a fortnight ago could not reach
 * Home at all (owner, 2026-09-17, from production). Deriving one shelf from
 * another's window was the bug, so the derivation is gone.
 */
export function readyToWatch(home: HomePage): EpisodeItem[] {
  return home.ready_to_watch.slice(0, SHELF_LIMIT).map((entry) => ({
    anime: entry.anime,
    episode: entry.episode,
    position: null,
    duration: entry.episode.rendition?.duration ?? null,
    onDevice: false,
    inRewatch: entry.in_rewatch === true,
  }))
}

/** Whole minutes left, or null when nothing knows how long the episode is. */
export function minutesLeft(item: EpisodeItem): number | null {
  const { position, duration } = item
  if (position === null || duration === null || duration <= 0) return null
  return Math.max(1, Math.round(Math.max(0, duration - position) / 60))
}

/** How far in, 0–1, or null when there is no fraction to state. */
export function fractionWatched(item: EpisodeItem): number | null {
  const { position, duration } = item
  if (position === null || duration === null || duration <= 0) return null
  return Math.min(1, Math.max(0, position / duration))
}

/** "24 min" — the episode's own length, or null when nothing recorded one. */
export function lengthText(item: EpisodeItem): string | null {
  const seconds = item.duration ?? item.episode.rendition?.duration ?? null
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null
  return `${String(Math.max(1, Math.round(seconds / 60)))} min`
}

/**
 * "Episode 12 · 9 min left", or the episode alone when there is nothing to add
 * — the Ready rail's own heading already says the episode is ready, and
 * repeating it on every card is noise. "In progress" is the honest middle
 * case: started, but nothing ever recorded how long the episode runs.
 * "On this device" closes a line whose only copy is the viewer's trip copy
 * (FR-A12, owner 2026-10-08): the server cannot stream it, so the card says
 * where it will play from.
 */
export function tileLine(item: EpisodeItem): string {
  const parts = [`Episode ${String(item.episode.number)}`]
  const left = minutesLeft(item)

  if (left !== null) parts.push(`${String(left)} min left`)
  else if (item.position !== null) parts.push('In progress')
  if (item.onDevice) parts.push('On this device')

  return parts.join(' · ')
}

/**
 * Whether pressing play has to ask Arc to fetch the episode first (FR-A14,
 * M20): its files are gone (deleted after watching, swept) or not here yet,
 * and no copy on this device plays it. The player demands it, then waits with
 * "Searching" / "Downloading n %", or shows the server's sentence when it
 * cannot.
 */
export function needsDemand(item: EpisodeItem): boolean {
  return item.episode.state !== 'ready' && !item.onDevice
}

/** The router state a play link carries: the demand, when one is needed. */
export function playState(item: EpisodeItem): WatchState | undefined {
  return needsDemand(item) ? { demand: true } : undefined
}

/** "Resume Frieren episode 5" / "Play Frieren episode 7": a card's accessible name. */
export function playName(item: EpisodeItem): string {
  const verb = item.position !== null ? 'Resume' : 'Play'
  return `${verb} ${item.anime.title.preferred} episode ${String(item.episode.number)}`
}

/** One key per episode, the same across both rails and the hero. */
export function episodeKey(animeId: number, number: number): string {
  return `${String(animeId)}:${String(number)}`
}
