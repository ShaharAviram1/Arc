import { useLayoutEffect, type ReactNode } from 'react'
import { domAnimation, LazyMotion, MotionConfig, MotionGlobalConfig } from 'motion/react'
import { tween, useReducedMotion } from '@/lib/motion'

/**
 * The motion layer's root (M22, `lib/motion.ts`), mounted once around the app.
 *
 * - `LazyMotion` with `domAnimation` loads only what the app uses
 *   (animations, variants, exit, hover/tap/focus), and `strict` makes a stray
 *   full `motion.*` component — which would pull every feature back into the
 *   bundle — throw. Components use `m.*`.
 * - `MotionConfig reducedMotion="user"` is the library's own reading of the
 *   setting: transforms off, opacity still fades. The spec asks for more —
 *   no motion at all (spec §5 "Motion") — so while the viewer asks for
 *   reduced motion animations are skipped (they jump to their end), in two
 *   halves because Motion reads them at different times:
 *   - `MotionConfig skipAnimations` is read when an element **mounts**, in
 *     render, so it covers first mount with no effect-timing gap;
 *   - an element mounted before the setting changed keeps what it read, so
 *     `MotionGlobalConfig.skipAnimations` (read whenever an animation
 *     **starts**) is also on while reduced, and its previous value restored
 *     after.
 *   An animation already running when the setting turns on finishes on its
 *   own clock (Motion has no public way to finish every running animation);
 *   Arc's entrances last at most 320 ms, and timer-driven motion reads
 *   `useReducedMotion` and does not start.
 * - The default transition is the entrance tween, so an `m.*` element with no
 *   transition of its own still moves on Arc's timing.
 */
export function MotionProvider({ children }: { children: ReactNode }) {
  const reduced = useReducedMotion()

  useLayoutEffect(() => {
    if (!reduced) return
    const previous = MotionGlobalConfig.skipAnimations
    MotionGlobalConfig.skipAnimations = true
    return () => {
      MotionGlobalConfig.skipAnimations = previous
    }
  }, [reduced])

  return (
    <LazyMotion features={domAnimation} strict>
      <MotionConfig reducedMotion="user" skipAnimations={reduced} transition={tween}>
        {children}
      </MotionConfig>
    </LazyMotion>
  )
}
