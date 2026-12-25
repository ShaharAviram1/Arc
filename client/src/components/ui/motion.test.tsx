import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AnimatePresence, m, MotionGlobalConfig, motion } from 'motion/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MotionProvider } from '@/components/ui/motion'
import { rise } from '@/lib/motion'
import { setReducedMotion } from '@/test/matchMedia'

afterEach(() => {
  // The suite-wide setting (`test/setup.ts`); a test below changes it.
  MotionGlobalConfig.skipAnimations = true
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

  it('renders m.* elements at their final state at once under the test config', () => {
    render(
      <MotionProvider>
        <m.div data-testid="card" variants={rise} initial="hidden" animate="visible">
          Card
        </m.div>
      </MotionProvider>,
    )
    const card = screen.getByTestId('card')
    expect(card).toHaveTextContent('Card')
    expect(card.style.opacity).toBe('1')
  })

  it('removes an exiting element without timers or waits', async () => {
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
    expect(screen.getByText('Note')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Hide' }))
    expect(screen.queryByText('Note')).not.toBeInTheDocument()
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

  it('skips every Motion animation while the viewer asks for reduced motion', () => {
    MotionGlobalConfig.skipAnimations = false
    const { unmount } = render(
      <MotionProvider>
        <p>Calm</p>
      </MotionProvider>,
    )
    expect(MotionGlobalConfig.skipAnimations).toBe(false)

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
