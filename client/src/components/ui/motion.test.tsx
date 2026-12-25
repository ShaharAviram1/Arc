import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AnimatePresence, m, MotionGlobalConfig, motion } from 'motion/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MotionProvider } from '@/components/ui/motion'
import { rise, staggerChild, staggerContainer } from '@/lib/motion'
import { setReducedMotion } from '@/test/matchMedia'
import { flushMotion } from '@/test/motionFrames'

afterEach(() => {
  // The suite-wide setting (`test/setup.ts`); the reduced-motion tests change it.
  MotionGlobalConfig.skipAnimations = true
})

const SLOW = { duration: 5, ease: 'linear' } as const

/** Mounts an element animating between arbitrary values and checks it lands. */
async function expectMountAnimationLands() {
  const { unmount } = render(
    <MotionProvider>
      <m.div
        data-testid="mover"
        initial={{ opacity: 0.2, x: 13 }}
        animate={{ opacity: 0.9, x: 47 }}
        transition={SLOW}
      />
    </MotionProvider>,
  )
  await flushMotion()
  const mover = screen.getByTestId('mover')
  expect(mover.style.opacity).toBe('0.9')
  expect(mover.style.transform).toBe('translateX(47px)')
  unmount()
}

function opacityOf(testId: string): number {
  return Number(screen.getByTestId(testId).style.opacity)
}

describe('Motion under Vitest (test/motionFrames.ts)', () => {
  it('lands a mount animation at its end value after flushMotion (first in the file)', async () => {
    await expectMountAnimationLands()
  })

  it('unmounts an exiting element after flushMotion', async () => {
    function Toggle() {
      const [shown, setShown] = useState(true)
      return (
        <MotionProvider>
          <button type="button" onClick={() => setShown(false)}>
            Hide
          </button>
          <AnimatePresence>
            {shown && (
              <m.p key="note" variants={rise} initial="hidden" animate="visible" exit="exit">
                Note
              </m.p>
            )}
          </AnimatePresence>
        </MotionProvider>
      )
    }
    const user = userEvent.setup()
    render(<Toggle />)
    await flushMotion()
    expect(screen.getByText('Note')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Hide' }))
    await flushMotion()
    expect(screen.queryByText('Note')).not.toBeInTheDocument()
  })

  it('lands a variant-driven stagger container and its children', async () => {
    render(
      <MotionProvider>
        <m.ul variants={staggerContainer} initial="hidden" animate="visible">
          {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
            <m.li key={i} data-testid={`item-${i}`} custom={i} variants={staggerChild}>
              {i}
            </m.li>
          ))}
        </m.ul>
      </MotionProvider>,
    )
    await flushMotion()
    for (let i = 0; i < 8; i += 1) {
      const item = screen.getByTestId(`item-${i}`)
      expect(item.style.opacity).toBe('1')
      expect(item.style.transform).toBe('none')
    }
  })

  it('leaves requestAnimationFrame alone for app code', async () => {
    const callback = vi.fn()
    requestAnimationFrame(callback)
    expect(callback).not.toHaveBeenCalled()
    await Promise.resolve()
    await Promise.resolve()
    expect(callback).not.toHaveBeenCalled()
    await vi.waitFor(() => {
      expect(callback).toHaveBeenCalledOnce()
    })
  })

  it('lands a mount animation under fake timers too', async () => {
    vi.useFakeTimers()
    try {
      await expectMountAnimationLands()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('MotionProvider', () => {
  it('renders its children', () => {
    render(
      <MotionProvider>
        <p>Inside</p>
      </MotionProvider>,
    )
    expect(screen.getByText('Inside')).toBeInTheDocument()
  })

  it('refuses a full motion.* component, which would pull every feature in', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(() =>
      render(
        <MotionProvider>
          <motion.div>Heavy</motion.div>
        </MotionProvider>,
      ),
    ).toThrow()
    error.mockRestore()
  })

  it('animates for real when motion is allowed (the control for the tests below)', async () => {
    MotionGlobalConfig.skipAnimations = false
    render(
      <MotionProvider>
        <m.div
          data-testid="slow"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={SLOW}
        />
      </MotionProvider>,
    )
    await flushMotion()
    expect(opacityOf('slow')).toBeLessThan(0.5)
  })

  it('does not animate at all on first mount under reduced motion', async () => {
    MotionGlobalConfig.skipAnimations = false
    setReducedMotion(true)
    render(
      <MotionProvider>
        <m.div
          data-testid="calm"
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={SLOW}
        />
      </MotionProvider>,
    )
    await flushMotion()
    expect(opacityOf('calm')).toBe(1)
  })

  it('makes later animations of an element mounted before reduced motion instant', async () => {
    MotionGlobalConfig.skipAnimations = false
    function Fader({ on }: { on: boolean }) {
      return (
        <MotionProvider>
          <m.div
            data-testid="fader"
            initial={false}
            animate={{ opacity: on ? 1 : 0.1 }}
            transition={SLOW}
          />
        </MotionProvider>
      )
    }
    const { rerender } = render(<Fader on={false} />)
    await flushMotion()
    expect(opacityOf('fader')).toBe(0.1)
    act(() => {
      setReducedMotion(true)
    })
    rerender(<Fader on />)
    await flushMotion()
    expect(opacityOf('fader')).toBe(1)
  })

  it('lets an animation already running finish on its own clock, and makes the next one instant', async () => {
    MotionGlobalConfig.skipAnimations = false
    function Fader({ on }: { on: boolean }) {
      return (
        <MotionProvider>
          <m.div
            data-testid="running"
            initial={{ opacity: 0 }}
            animate={{ opacity: on ? 1 : 0.5 }}
            transition={SLOW}
          />
        </MotionProvider>
      )
    }
    const { rerender } = render(<Fader on={false} />)
    await flushMotion()
    expect(opacityOf('running')).toBeLessThan(0.25)
    act(() => {
      setReducedMotion(true)
    })
    // Motion has no public way to finish a running animation: it keeps going.
    await flushMotion()
    expect(opacityOf('running')).toBeLessThan(0.5)
    // The next animation it starts is instant.
    rerender(<Fader on />)
    await flushMotion()
    expect(opacityOf('running')).toBe(1)
  })

  it('puts the suite-wide skip flag back when reduced motion turns off', () => {
    MotionGlobalConfig.skipAnimations = false
    const { unmount } = render(
      <MotionProvider>
        <p>Calm</p>
      </MotionProvider>,
    )
    act(() => {
      setReducedMotion(true)
    })
    expect(MotionGlobalConfig.skipAnimations).toBe(true)
    act(() => {
      setReducedMotion(false)
    })
    expect(MotionGlobalConfig.skipAnimations).toBe(false)
    act(() => {
      setReducedMotion(true)
    })
    unmount()
    expect(MotionGlobalConfig.skipAnimations).toBe(false)
  })
})

describe('order independence', () => {
  it('lands a mount animation at its end value after flushMotion (last in the file)', async () => {
    await expectMountAnimationLands()
  })
})
