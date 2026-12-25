import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useEntrance } from '@/lib/entrance'

describe('useEntrance', () => {
  it('stays still for data that was on hand at the first paint', () => {
    const { result, rerender } = renderHook(({ ready }) => useEntrance(ready, 'a'), {
      initialProps: { ready: true },
    })
    expect(result.current).toBe(false)
    // A refetch: same view, still ready.
    rerender({ ready: true })
    expect(result.current).toBe(false)
  })

  it('enters for data that arrives after the first paint', () => {
    const { result, rerender } = renderHook(({ ready }) => useEntrance(ready, 'a'), {
      initialProps: { ready: false },
    })
    expect(result.current).toBe(true)
    rerender({ ready: true })
    expect(result.current).toBe(true)
  })

  it('enters once the view changes, even from cache, and keeps entering', () => {
    const { result, rerender } = renderHook(({ view }) => useEntrance(true, view), {
      initialProps: { view: 'a' },
    })
    expect(result.current).toBe(false)
    rerender({ view: 'b' })
    expect(result.current).toBe(true)
    rerender({ view: 'a' })
    expect(result.current).toBe(true)
  })
})
