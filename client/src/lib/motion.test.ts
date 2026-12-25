import { act, renderHook } from '@testing-library/react'
import type { NavigateFunction } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  navigateWithTransition,
  prefersReducedMotion,
  progressStyle,
  STAGGER_CAP,
  staggerChild,
  staggerDelay,
  staggerStyle,
  supportsViewTransitions,
  useReducedMotion,
  withViewTransition,
} from '@/lib/motion'
import { setReducedMotion } from '@/test/matchMedia'

/** Gives jsdom's document a `startViewTransition` that runs the update at once. */
function stubViewTransitions() {
  const start = vi.fn((update: () => void) => {
    update()
    return {} as ViewTransition
  })
  Object.defineProperty(document, 'startViewTransition', {
    value: start,
    configurable: true,
    writable: true,
  })
  return start
}

afterEach(() => {
  Reflect.deleteProperty(document, 'startViewTransition')
})

describe('useReducedMotion', () => {
  it('is false by default', () => {
    const { result } = renderHook(() => useReducedMotion())
    expect(result.current).toBe(false)
  })

  it('is true when the system asks for reduced motion', () => {
    setReducedMotion(true)
    const { result } = renderHook(() => useReducedMotion())
    expect(result.current).toBe(true)
  })

  it('follows the setting when it changes', () => {
    const { result } = renderHook(() => useReducedMotion())
    expect(result.current).toBe(false)
    act(() => {
      setReducedMotion(true)
    })
    expect(result.current).toBe(true)
    act(() => {
      setReducedMotion(false)
    })
    expect(result.current).toBe(false)
  })

  it('is false where matchMedia does not exist', () => {
    vi.stubGlobal('matchMedia', undefined)
    const { result } = renderHook(() => useReducedMotion())
    expect(result.current).toBe(false)
    expect(prefersReducedMotion()).toBe(false)
    vi.unstubAllGlobals()
  })

  it('has an imperative twin for handlers', () => {
    expect(prefersReducedMotion()).toBe(false)
    setReducedMotion(true)
    expect(prefersReducedMotion()).toBe(true)
  })
})

describe('stagger', () => {
  it('steps 40ms per item', () => {
    expect(staggerDelay(0)).toBe(0)
    expect(staggerDelay(1)).toBeCloseTo(0.04)
    expect(staggerDelay(3)).toBeCloseTo(0.12)
  })

  it('caps at six steps so a long rail is in within a third of a second', () => {
    expect(STAGGER_CAP).toBe(6)
    expect(staggerDelay(6)).toBeCloseTo(0.24)
    expect(staggerDelay(40)).toBeCloseTo(0.24)
  })

  it('treats a negative, fractional or non-finite index sanely', () => {
    expect(staggerDelay(-3)).toBe(0)
    expect(staggerDelay(2.7)).toBeCloseTo(0.08)
    expect(staggerDelay(Number.NaN)).toBe(0)
    expect(staggerDelay(Number.POSITIVE_INFINITY)).toBe(0)
  })

  it('sets --i for the CSS utility, clamped the same way', () => {
    expect(staggerStyle(0)).toEqual({ '--i': 0 })
    expect(staggerStyle(4)).toEqual({ '--i': 4 })
    expect(staggerStyle(12)).toEqual({ '--i': 6 })
    expect(staggerStyle(-1)).toEqual({ '--i': 0 })
  })

  it('gives each Motion child its own capped delay', () => {
    const visible = staggerChild.visible as (i: number) => { transition: { delay: number } }
    expect(visible(2).transition.delay).toBeCloseTo(0.08)
    expect(visible(99).transition.delay).toBeCloseTo(0.24)
  })
})

describe('progressStyle', () => {
  it('clamps the value to 0..1', () => {
    expect(progressStyle(0.42)).toEqual({ '--value': 0.42 })
    expect(progressStyle(1.7)).toEqual({ '--value': 1 })
    expect(progressStyle(-0.2)).toEqual({ '--value': 0 })
  })

  it('draws an empty bar for a missing value', () => {
    expect(progressStyle(null)).toEqual({ '--value': 0 })
    expect(progressStyle(undefined)).toEqual({ '--value': 0 })
    expect(progressStyle(Number.NaN)).toEqual({ '--value': 0 })
  })
})

describe('navigateWithTransition', () => {
  it('is a plain navigation where the browser has no view transitions (jsdom)', () => {
    expect(supportsViewTransitions()).toBe(false)
    const navigate = vi.fn() as unknown as NavigateFunction
    navigateWithTransition(navigate, '/schedule', { replace: true })
    expect(navigate).toHaveBeenCalledWith('/schedule', { replace: true, viewTransition: false })
  })

  it('asks the router for a view transition where the browser has them', () => {
    stubViewTransitions()
    expect(supportsViewTransitions()).toBe(true)
    const navigate = vi.fn() as unknown as NavigateFunction
    navigateWithTransition(navigate, '/list')
    expect(navigate).toHaveBeenCalledWith('/list', { viewTransition: true })
  })

  it('does not ask for one when the viewer wants reduced motion', () => {
    stubViewTransitions()
    setReducedMotion(true)
    const navigate = vi.fn() as unknown as NavigateFunction
    navigateWithTransition(navigate, '/list')
    expect(navigate).toHaveBeenCalledWith('/list', { viewTransition: false })
  })
})

describe('withViewTransition', () => {
  it('runs the update directly without the API', () => {
    const update = vi.fn()
    withViewTransition(update)
    expect(update).toHaveBeenCalledOnce()
  })

  it('runs the update inside a view transition with the API', () => {
    const start = stubViewTransitions()
    const update = vi.fn()
    withViewTransition(update)
    expect(start).toHaveBeenCalledWith(update)
    expect(update).toHaveBeenCalledOnce()
  })

  it('skips the transition under reduced motion', () => {
    const start = stubViewTransitions()
    setReducedMotion(true)
    const update = vi.fn()
    withViewTransition(update)
    expect(start).not.toHaveBeenCalled()
    expect(update).toHaveBeenCalledOnce()
  })
})
