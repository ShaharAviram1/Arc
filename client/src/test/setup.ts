import '@testing-library/jest-dom/vitest'
// Must come before `motion/react`: see the module.
import { restoreAnimationFrame } from '@/test/motionFrames'
import { MotionGlobalConfig } from 'motion/react'
import { beforeEach } from 'vitest'
import { clearAspectCache } from '@/components/ui/aspect'
import { setDownloads } from '@/offline/downloads'
import { openStore } from '@/offline/store'
import { installMatchMedia } from '@/test/matchMedia'

/**
 * Motion (M22) never animates under Vitest. `skipAnimations` makes every
 * Motion animation jump straight to its final values, and `motionFrames.ts`
 * makes Motion's frame loop run inside the call that scheduled it, so a
 * component that enters, exits or cross-fades is in its end state as soon as
 * `render` or `act` returns: no fake timers, no waits. CSS keyframes never
 * run either (`css: false` in `vite.config.ts`).
 */
MotionGlobalConfig.skipAnimations = true
restoreAnimationFrame()

/**
 * jsdom has no `matchMedia`. A stub where every query answers false (motion
 * allowed, desktop width, not installed: what the app assumed when the
 * function was absent) is installed before each test; a test changes one
 * answer with `setMediaQuery` / `setReducedMotion` from `test/matchMedia.ts`.
 */
beforeEach(() => {
  installMatchMedia()
})

/**
 * Measured image shapes live in a module-level store for the life of the tab
 * (see `components/ui/aspect.ts`), which is what stops Watch Now's carousel
 * flashing the blurred wash on every rotation — and what would otherwise leak
 * between tests: the suites measure one and the same fixture url as a 16:9
 * backdrop in one test and a 4.75:1 strip in the next.
 */
beforeEach(() => {
  clearAspectCache()
})

/**
 * The offline caches (FR-S9) are module-level memory stores under jsdom (no
 * IndexedDB): a remembered user or page from one test would otherwise answer
 * for a network failure in the next. The outbox's own store is left to the
 * outbox suites, which manage it themselves.
 */
beforeEach(async () => {
  setDownloads(null)
  await Promise.all(
    (['downloads', 'player', 'payloads', 'covers', 'session'] as const).map((name) =>
      openStore(name).clear(),
    ),
  )
})
