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
 *   reduced motion every Motion animation also jumps straight to its end
 *   (`MotionGlobalConfig.skipAnimations`), and the previous value comes back
 *   when they stop asking. Vitest sets the same flag for the whole suite
 *   (`test/setup.ts`).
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
      <MotionConfig reducedMotion="user" transition={tween}>
        {children}
      </MotionConfig>
    </LazyMotion>
  )
}
