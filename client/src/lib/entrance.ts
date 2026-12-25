import { useState } from 'react'

/**
 * Whether a list on a browse page should enter in a wave (`Stagger`'s
 * `appear`, `ProgressBar`'s `grow`) — spec §5 "Motion": content shown from a
 * cached answer appears at once on the page's first paint, and anything that
 * arrives later (a first fetch, a new season, a moved day window, a new run)
 * enters.
 *
 * `ready` is whether the page's data is on hand at this render; what counts is
 * its value on the **first** render. `view` names what is on screen (a season,
 * a window start, a run id): once it changes the page is no longer on its
 * first paint, so from then on every newly mounted list enters, even from
 * cache — the viewer asked for something and it arrives.
 *
 * A refetch changes neither, and a `Stagger` reads `appear` only when it
 * mounts, so a refetch never replays the entrance.
 */
export function useEntrance(ready: boolean, view: string | number = ''): boolean {
  const [first, setFirst] = useState(() => ({ view, cached: ready }))
  if (first.cached && first.view !== view) {
    // Adjusting state during render: React re-renders before committing.
    setFirst({ view, cached: false })
  }
  return !(first.cached && first.view === view)
}
