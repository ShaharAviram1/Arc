/**
 * The React side of the download manager (spec FR-S9).
 *
 * `useDownloadsSession` is called once, by the signed-in shell
 * (`RequireAuth`), beside the outbox's session: it tells the manager who is
 * signed in, reconciles what is on disk with what was recorded, and wires the
 * two automatic recoveries (back on screen, back online). `useDownloads` is
 * what the Show page, the Downloads page and the player read.
 */

import { useEffect, useSyncExternalStore } from 'react'
import {
  downloads,
  type DownloadManager,
  type DownloadRecord,
  type Downloads,
} from '@/offline/downloads'
import { outbox, type Outbox } from '@/offline/outbox'

/**
 * Watched copies leave the device (owner, 2026-10-08): what the outbox
 * announces about completions the server accepted marks the records, and
 * every flush that reached the server is a pass. Returns the unwire.
 */
export function wireWatchedRemoval(box: Outbox, manager: DownloadManager): () => void {
  const unwatched = box.onWatched((userId, episodeId, watched) => {
    void manager.noteWatched(userId, episodeId, watched)
  })
  const unflushed = box.onFlushed(() => {
    void manager.removeWatched()
    // A flush that landed is the queue's "back online": a holdings report
    // that waited for the network goes now (M20, FR-S9).
    void manager.reportHoldingsIfPending()
  })
  return () => {
    unwatched()
    unflushed()
  }
}

export function useDownloadsSession(userId: number | null): void {
  useEffect(() => {
    const manager = downloads()
    manager.setOwner(userId)
    void manager.hydrate()
    if (userId === null) return undefined
    const unlisten = manager.listen()
    const unwire = wireWatchedRemoval(outbox(), manager)
    return () => {
      unwire()
      unlisten()
    }
  }, [userId])
}

/** This device's "Remove episodes once watched" switch. */
export function useRemoveWatched(): boolean {
  const manager = downloads()
  return useSyncExternalStore(manager.subscribe, manager.getRemoveWatched, manager.getRemoveWatched)
}

export function useDownloads(): Downloads {
  const manager = downloads()
  return useSyncExternalStore(manager.subscribe, manager.getSnapshot, manager.getSnapshot)
}

/** States of a copy still on its way to this device. */
const IN_FLIGHT: ReadonlySet<DownloadRecord['state']> = new Set([
  'fetching',
  'queued',
  'preparing',
  'downloading',
])

/**
 * How many episodes are on their way to this device — queued, being prepared
 * on the server, or downloading — for the shell's downloads badge (M22).
 */
export function downloadsInFlight(records: Downloads): number {
  return Object.values(records).filter((record) => IN_FLIGHT.has(record.state)).length
}

/** {@link downloadsInFlight} for the signed-in account, live. */
export function useDownloadsInFlight(): number {
  return downloadsInFlight(useDownloads())
}

/** One episode's record for the signed-in account, or `undefined`. */
export function useDownload(episodeId: number): DownloadRecord | undefined {
  return useDownloads()[episodeId]
}
