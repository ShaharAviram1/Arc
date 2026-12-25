/**
 * Makes Motion's frame loop synchronous under Vitest (M22). Imported by
 * `setup.ts` **before** `motion/react`, because Motion's frame batcher keeps
 * the `requestAnimationFrame` it finds when its module is first evaluated.
 *
 * `MotionGlobalConfig.skipAnimations` (set in `setup.ts`) makes every
 * animation jump to its final values, but Motion still applies them on the
 * next animation frame — so without this an element would sit at its
 * `initial` style, and an exiting one in the DOM, until a frame passed, and a
 * test would have to wait for it. With it, the frame runs inside the call
 * that scheduled it: by the time `render` or `act` returns, an entrance has
 * landed and an exit has unmounted.
 *
 * A frame that keeps scheduling frames (an endless loop under a real clock,
 * such as `useAnimationFrame`) would recurse forever if it ran synchronously,
 * so past a small nesting depth the frame is handed to a real timer instead.
 * The browser's own `requestAnimationFrame` is put back as soon as Motion has
 * loaded (`restoreAnimationFrame`), so nothing else in the app sees this.
 */

const MAX_SYNC_DEPTH = 8

let depth = 0

function syncFrame(callback: FrameRequestCallback): number {
  if (depth >= MAX_SYNC_DEPTH) {
    // A keep-alive loop: let it run on a real clock rather than forever here.
    return setTimeout(() => {
      callback(performance.now())
    }, 16) as unknown as number
  }
  depth += 1
  try {
    callback(performance.now())
  } finally {
    depth -= 1
  }
  return 0
}

const original = globalThis.requestAnimationFrame

globalThis.requestAnimationFrame = syncFrame

/** Puts the environment's own `requestAnimationFrame` back once Motion has captured ours. */
export function restoreAnimationFrame(): void {
  globalThis.requestAnimationFrame = original
}
