import { vi } from 'vitest'
import { REDUCED_MOTION_MEDIA_QUERY } from '@/lib/media'

/**
 * A `matchMedia` for jsdom, which has none (M22). Every query answers false
 * — desktop width, motion allowed, not installed — exactly as the app read
 * the absent function before, until a test says otherwise with
 * {@link setMediaQuery}. Lists are live: changing a query's answer notifies
 * the listeners subscribed to it, as a browser does, so a hook built on
 * `useSyncExternalStore` re-renders.
 *
 * Installed through `vi.stubGlobal` before every test (`setup.ts`), so a
 * suite that stubs its own (`test/device.ts`, `Layout.test.tsx`) replaces it,
 * and its `vi.unstubAllGlobals()` simply takes it away again.
 */

type Listener = (event: MediaQueryListEvent) => void

const answers = new Map<string, boolean>()
const listeners = new Map<string, Set<Listener>>()

function listenersFor(query: string): Set<Listener> {
  let set = listeners.get(query)
  if (set === undefined) {
    set = new Set()
    listeners.set(query, set)
  }
  return set
}

function list(query: string): MediaQueryList {
  return {
    get matches() {
      return answers.get(query) ?? false
    },
    media: query,
    onchange: null,
    addEventListener: (_type: string, listener: Listener) => {
      listenersFor(query).add(listener)
    },
    removeEventListener: (_type: string, listener: Listener) => {
      listenersFor(query).delete(listener)
    },
    addListener: (listener: Listener) => {
      listenersFor(query).add(listener)
    },
    removeListener: (listener: Listener) => {
      listenersFor(query).delete(listener)
    },
    dispatchEvent: () => false,
  } as unknown as MediaQueryList
}

/** Installs the stub with every query answering false. */
export function installMatchMedia(): void {
  answers.clear()
  listeners.clear()
  vi.stubGlobal('matchMedia', list)
}

/** Changes one query's answer and tells its listeners. */
export function setMediaQuery(query: string, matches: boolean): void {
  answers.set(query, matches)
  const event = { matches, media: query } as MediaQueryListEvent
  for (const listener of [...listenersFor(query)]) listener(event)
}

/** The viewer's reduced-motion setting. */
export function setReducedMotion(reduced: boolean): void {
  setMediaQuery(REDUCED_MOTION_MEDIA_QUERY, reduced)
}
