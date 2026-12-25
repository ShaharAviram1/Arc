/**
 * The motion layer's shared vocabulary (M22; spec §5 "Motion", architecture.md
 * §3 "Client shell and design tokens (M22)").
 *
 * Arc's JS motion is the Motion library (`motion/react`), loaded through
 * `LazyMotion` with the `domAnimation` features and wrapped in
 * `MotionConfig reducedMotion="user"` once, at the app root
 * (`components/ui/motion.tsx`). Components animate with `m.*` elements and
 * the presets below, so every entrance, press and cross-fade in the app has
 * the same timing. Simple hover and press states stay CSS (`press`, `lift`
 * in `index.css`), on the same duration tokens.
 *
 * Three rules from the spec hold here: only transform and opacity animate;
 * nothing waits for an animation before it can be used (entrances finish
 * within about a third of a second); and a viewer who asks for reduced motion
 * gets none — `MotionConfig` handles the Motion library, the global CSS rule
 * handles CSS, and anything driven by a timer reads {@link useReducedMotion}.
 *
 * `domAnimation` covers animations, variants, exit animations and the hover,
 * tap and focus gestures. It does **not** carry layout animations (`layout`,
 * `layoutId`) or drag; those need `domMax`. A sliding indicator therefore
 * animates a measured `x` with {@link indicatorTransition}, taking the new
 * item's size at once (`components/ui/SlidingIndicator.tsx`).
 */

import type { CSSProperties } from 'react'
import type { NavigateFunction, NavigateOptions, To } from 'react-router-dom'
import type { Transition, Variants } from 'motion/react'
import { REDUCED_MOTION_MEDIA_QUERY, usePrefersReducedMotion } from '@/lib/media'

/** The duration tokens of `index.css` (`--dur-1/2/3`), in seconds for Motion. */
export const DURATION = {
  /** A press. */
  1: 0.12,
  /** A hover, a fade. */
  2: 0.2,
  /** An entrance, a cross-fade. */
  3: 0.32,
} as const

/** `--ease-arc`: quick out of the gate, soft landing. */
export const EASE_ARC = [0.2, 0.8, 0.2, 1] as const
/** `--ease-out-quint`: for bars that draw to a value. */
export const EASE_OUT_QUINT = [0.22, 1, 0.36, 1] as const

/** `--stagger-step`, in seconds. */
export const STAGGER_STEP = 0.04
/** Items after this many enter together, so a long rail is in within ~⅓ s. */
export const STAGGER_CAP = 6

/** The delay, in seconds, of the `index`-th item of a staggered entrance. */
export function staggerDelay(index: number): number {
  const step = Number.isFinite(index) ? Math.min(Math.max(Math.floor(index), 0), STAGGER_CAP) : 0
  return step * STAGGER_STEP
}

/**
 * The inline style for the CSS `stagger` utility: sets `--i`, clamped to
 * `0..STAGGER_CAP`, so `animation-delay: calc(min(var(--i), 6) * 40ms)` holds
 * even for a caller that passes a negative or fractional index.
 */
export function staggerStyle(index: number): CSSProperties {
  return { '--i': Math.round(staggerDelay(index) / STAGGER_STEP) } as CSSProperties
}

/**
 * The inline style for the CSS `progress-scale` utility: `--value` clamped to
 * `0..1`. A missing or non-finite value draws an empty bar.
 */
export function progressStyle(value: number | null | undefined): CSSProperties {
  const v =
    typeof value === 'number' && Number.isFinite(value) ? Math.min(Math.max(value, 0), 1) : 0
  return { '--value': v } as CSSProperties
}

/** The default tween: an entrance's length on the arc easing. */
export const tween: Transition = { duration: DURATION[3], ease: EASE_ARC }

/** A firm spring for press and lift: settles fast, barely overshoots. */
export const pressSpring: Transition = { type: 'spring', stiffness: 520, damping: 32, mass: 0.6 }

/**
 * What a sliding indicator (the nav pill, a segmented control) moves on: a
 * 240 ms ease-out quint, not a spring (M22 T1b fix). A known length is what
 * the labels' ink swap is timed against (`INDICATOR_INK_SWAP`), it settles
 * well inside the ~280 ms the pill may take, and it never overshoots.
 */
export const indicatorTransition: Transition = { duration: 0.24, ease: EASE_OUT_QUINT }

/** Rise 8px out of transparency. `initial="hidden" animate="visible"`. */
export const rise: Variants = {
  hidden: { opacity: 0, y: 8 },
  visible: { opacity: 1, y: 0, transition: tween },
  exit: { opacity: 0, y: -4, transition: { duration: DURATION[2], ease: EASE_ARC } },
}

/** Fade in and out, nothing else. */
export const fade: Variants = {
  hidden: { opacity: 0 },
  visible: { opacity: 1, transition: tween },
  exit: { opacity: 0, transition: { duration: DURATION[2], ease: EASE_ARC } },
}

/** The parent of a staggered entrance: it only orchestrates its children. */
export const staggerContainer: Variants = {
  hidden: {},
  visible: { transition: { staggerChildren: STAGGER_STEP } },
}

/**
 * One child of a staggered entrance that knows its own index (`custom={i}`),
 * for lists where the container cannot orchestrate (virtualised rows, items
 * added later). Capped like the CSS utility.
 */
export const staggerChild: Variants = {
  hidden: { opacity: 0, y: 8 },
  visible: (index: number) => ({
    opacity: 1,
    y: 0,
    transition: { ...tween, delay: staggerDelay(index) },
  }),
}

/**
 * Two stacked layers swapping (the hero): key each by its item's id inside
 * `AnimatePresence` and spread this on the `m.div`.
 */
export const crossFade = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  exit: { opacity: 0 },
  transition: tween,
} as const

/** Spread on an `m.*` element: a card that lifts under a pointer and presses in. */
export const liftGesture = {
  whileHover: { y: -2, scale: 1.02 },
  whileTap: { scale: 0.97 },
  transition: pressSpring,
} as const

/** Spread on an `m.*` element: press-in feedback only. */
export const pressGesture = {
  whileTap: { scale: 0.97 },
  transition: pressSpring,
} as const

/**
 * True when the viewer has asked the OS for reduced motion. The one hook for
 * it — the same `matchMedia` subscription the shell already uses
 * (`lib/media.ts`); `MotionConfig reducedMotion="user"` reads the same query.
 */
export const useReducedMotion: () => boolean = usePrefersReducedMotion

/** {@link useReducedMotion} outside React (an event handler, a callback). */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia(REDUCED_MOTION_MEDIA_QUERY).matches
}

/**
 * Whether this browser can run a same-document view transition. iPadOS 18,
 * Chrome 111; not jsdom, not older Safari.
 */
export function supportsViewTransitions(): boolean {
  return typeof document !== 'undefined' && typeof document.startViewTransition === 'function'
}

/**
 * Runs a DOM update inside a view transition where the browser has them and
 * the viewer has not asked for reduced motion; otherwise just runs it.
 */
export function withViewTransition(update: () => void): void {
  if (!supportsViewTransitions() || prefersReducedMotion()) {
    update()
    return
  }
  document.startViewTransition(update)
}

/**
 * Navigates with the route cross-fade (`::view-transition-old/new(root)` in
 * `index.css`). React Router runs the transition itself when asked
 * (`viewTransition: true`), which is what keeps the snapshot in step with its
 * own rendering; it is asked only where the browser can and the viewer wants
 * motion, so everywhere else this is a plain navigation. The Player route
 * opts out by not using this.
 */
export function navigateWithTransition(
  navigate: NavigateFunction,
  to: To,
  options?: NavigateOptions,
): void {
  const viewTransition = supportsViewTransitions() && !prefersReducedMotion()
  void navigate(to, { ...options, viewTransition })
}
