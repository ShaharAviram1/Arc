/**
 * Motion under Vitest (M22): **the contract for every component test.**
 *
 *     render(<MotionProvider><Thing /></MotionProvider>)
 *     await flushMotion()
 *     // every Motion animation started so far is at its end value,
 *     // and every element that was exiting has unmounted.
 *
 * After any interaction that starts an animation or an exit (a click, a
 * rerender), `await flushMotion()` again before asserting on the result.
 * Assertions that do not care about motion (text, roles, the presence of an
 * element that is entering) need no flush: entering elements are in the DOM
 * from the first render, only their style is still at `initial`.
 *
 * How it holds:
 * - `setup.ts` sets `MotionGlobalConfig.skipAnimations = true`, so every
 *   Motion animation is made instant: its end value is applied on the next
 *   Motion frame.
 * - Motion's frame batcher keeps the `requestAnimationFrame` it finds when
 *   its module is first evaluated. This module is imported by `setup.ts`
 *   **before** `motion/react` and hands it `motionFrame`, which runs the
 *   frame in a **microtask** — after the job that asked for it has been
 *   queued (Motion wakes the loop before queueing the job, so a synchronous
 *   frame would run on empty queues and strand it). Then the environment's
 *   own `requestAnimationFrame` is put back (`restoreAnimationFrame`), so app
 *   code that calls `requestAnimationFrame` (the player) is untouched.
 * - {@link flushMotion} waits inside `act` a macrotask turn at a time (by
 *   then the microtask queue has drained) until no Motion frame is pending,
 *   so an exit's unmount and anything its commit schedules both land. It
 *   works with fake timers too (it advances them instead of waiting).
 * - A frame loop that never stops (an animation running with
 *   `skipAnimations` switched off by a test) would starve the event loop as
 *   microtasks, so past `MAX_MICROTASK_FRAMES` frames in one turn the next
 *   frame goes to a 16 ms timer instead; `flushMotion` waits for that timer
 *   when one is pending, so a job queued behind it still runs.
 */

import { act } from '@testing-library/react'
import { vi } from 'vitest'

const MAX_MICROTASK_FRAMES = 50
const FRAME_MS = 16
const MAX_FLUSH_TURNS = 10

let framesThisTurn = 0
let resetQueued = false
/** Frames handed out and not yet run, and how many of those wait on a timer. */
let pending = 0
let pendingOnTimer = 0

function motionFrame(callback: FrameRequestCallback): number {
  if (!resetQueued) {
    resetQueued = true
    setTimeout(() => {
      framesThisTurn = 0
      resetQueued = false
    }, 0)
  }
  pending += 1
  if (framesThisTurn >= MAX_MICROTASK_FRAMES) {
    pendingOnTimer += 1
    return setTimeout(() => {
      pending -= 1
      pendingOnTimer -= 1
      callback(performance.now())
    }, FRAME_MS) as unknown as number
  }
  framesThisTurn += 1
  queueMicrotask(() => {
    pending -= 1
    callback(performance.now())
  })
  return 0
}

const original = globalThis.requestAnimationFrame

globalThis.requestAnimationFrame = motionFrame

/** Puts the environment's own `requestAnimationFrame` back once Motion has captured ours. */
export function restoreAnimationFrame(): void {
  globalThis.requestAnimationFrame = original
}

async function oneTurn(ms: number): Promise<void> {
  if (vi.isFakeTimers()) {
    await vi.advanceTimersByTimeAsync(ms)
  } else {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, ms)
    })
  }
}

/**
 * Lets every pending Motion frame run: afterwards, animations started so far
 * are at their end values and exiting elements have unmounted. Waits a turn
 * at a time inside `act` until no Motion frame is pending (at most
 * `MAX_FLUSH_TURNS` turns, so an animation a test left running for real
 * cannot hold it forever).
 */
export async function flushMotion(): Promise<void> {
  for (let turn = 0; turn < MAX_FLUSH_TURNS; turn += 1) {
    const wait = pendingOnTimer > 0 ? FRAME_MS + 1 : 0
    await act(() => oneTurn(wait))
    if (pending === 0) return
  }
}
