import { QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MotionProvider } from '@/components/ui/motion'
import type { PlayInfo } from '@/lib/playback'
import { createQueryClient } from '@/lib/queryClient'
import { Player } from '@/pages/Player'
import { PLAY_INFO, PLAY_INFO_EPISODE_2, PLAY_INFO_NEXT_READY } from '@/test/animeFixtures'
import { mockApi, requestsMade, TEST_USER, type MockRoutes } from '@/test/apiMock'
import { Events, instances, resetHls } from '@/test/hlsMock'
import { setReducedMotion } from '@/test/matchMedia'
import { flushMotion } from '@/test/motionFrames'

vi.mock('hls.js', async () => await import('@/test/hlsMock'))

/**
 * The M22 chrome (T9): the speed menu, Skip 1:25, the end card's countdown,
 * the chrome's fade and slide, and the subtitles still clearing the new
 * bottom block (FR-S11). The behaviour the chrome only re-dresses is in
 * `Player.test.tsx` and its siblings.
 */

const PLAY_PATH = 'GET /api/episodes/9001/play'
const NEXT_PLAY = 'GET /api/episodes/9002/play'
const NO_PROGRESS = { completed: false, newly_completed: false, list_progress: null }

function renderPlayer(routes: MockRoutes, { motion = false } = {}) {
  const fetchMock = mockApi({
    'GET /api/auth/me': { body: TEST_USER },
    'POST /api/progress': { body: NO_PROGRESS },
    ...routes,
  })
  const router = createMemoryRouter(
    [
      { path: '/watch/:episodeId', element: <Player /> },
      { path: '/anime/:id', element: <p>show page</p> },
    ],
    { initialEntries: ['/watch/9001'] },
  )
  const tree = (
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  render(motion ? <MotionProvider>{tree}</MotionProvider> : tree)
  return { fetchMock, router }
}

/** jsdom's media element is inert; these make it move (see `Player.test.tsx`). */
function equipVideo(video: HTMLVideoElement, duration = 1436.8): void {
  let paused = true
  let currentTime = 0
  let playbackRate = 1
  let defaultPlaybackRate = 1
  Object.defineProperties(video, {
    paused: { configurable: true, get: () => paused },
    playbackRate: {
      configurable: true,
      get: () => playbackRate,
      set: (value: number) => {
        playbackRate = value
      },
    },
    defaultPlaybackRate: {
      configurable: true,
      get: () => defaultPlaybackRate,
      set: (value: number) => {
        defaultPlaybackRate = value
      },
    },
    currentTime: {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => {
        currentTime = value
      },
    },
    duration: { configurable: true, get: () => duration },
    play: {
      configurable: true,
      value: () => {
        paused = false
        fireEvent.play(video)
        return Promise.resolve()
      },
    },
    pause: {
      configurable: true,
      value: () => {
        paused = true
        fireEvent.pause(video)
      },
    },
  })
}

async function readyVideo(): Promise<HTMLVideoElement> {
  await waitFor(() => {
    expect(instances).toHaveLength(1)
  })
  const video = document.querySelector('video')
  if (video === null) throw new Error('no video element rendered')
  equipVideo(video)
  await act(async () => {
    fireEvent.loadedMetadata(video)
    await Promise.resolve()
  })
  return video
}

function at(video: HTMLVideoElement, position: number): void {
  act(() => {
    video.currentTime = position
    fireEvent.timeUpdate(video)
  })
}

/**
 * Winds the fake clock on, a second at a time: each countdown second is a
 * timer the previous one's render schedules, so one long jump inside a
 * single `act` would run only the first.
 */
function tick(ms: number): void {
  for (let left = ms; left > 0; left -= 1000) {
    act(() => {
      vi.advanceTimersByTime(Math.min(1000, left))
    })
  }
}

beforeEach(() => {
  resetHls()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('the speed menu (M22)', () => {
  it('opens a menu of rates on the chosen one, and applies the choice to the element', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO } })
    const video = await readyVideo()
    const user = userEvent.setup()

    const pill = screen.getByRole('button', { name: 'Speed 1×' })
    expect(pill).toHaveAttribute('aria-haspopup', 'menu')
    expect(pill).toHaveAttribute('aria-expanded', 'false')
    await user.click(pill)

    const menu = screen.getByRole('menu', { name: 'Playback speed' })
    expect(pill).toHaveAttribute('aria-expanded', 'true')
    const items = within(menu).getAllByRole('menuitemradio')
    expect(items.map((item) => item.textContent)).toEqual([
      '0.75×',
      '1× Normal✓',
      '1.25×',
      '1.5×',
      '2×',
    ])
    // Opened on the rate in force, which is the only one checked.
    expect(items[1]).toHaveFocus()
    expect(items.filter((item) => item.getAttribute('aria-checked') === 'true')).toEqual([items[1]])

    // Down to 1.25×, and Enter: chosen, closed, focus back on the pill.
    await user.keyboard('{ArrowDown}{Enter}')
    expect(video.playbackRate).toBe(1.25)
    expect(video.defaultPlaybackRate).toBe(1.25)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    const renamed = screen.getByRole('button', { name: 'Speed 1.25×' })
    expect(renamed).toHaveFocus()
    expect(renamed).toHaveTextContent('1.25×')
  })

  it('keeps the page’s shortcuts out of the menu, and Escape returns focus', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO } })
    const video = await readyVideo()
    const user = userEvent.setup()
    at(video, 100)
    const paused = video.paused

    await user.click(screen.getByRole('button', { name: 'Speed 1×' }))
    // Space chooses (here: the rate already in force), it does not pause;
    // the arrows move in the menu and do not seek.
    await user.keyboard('{ArrowUp}')
    expect(
      within(screen.getByRole('menu')).getByRole('menuitemradio', { name: '0.75×' }),
    ).toHaveFocus()
    await user.keyboard('{ArrowLeft}')
    expect(video.currentTime).toBe(100)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Speed 1×' })).toHaveFocus()
    expect(video.playbackRate).toBe(1)
    expect(video.paused).toBe(paused)

    await user.click(screen.getByRole('button', { name: 'Speed 1×' }))
    await user.keyboard('{End} ')
    expect(video.playbackRate).toBe(2)
    expect(video.paused).toBe(paused)
  })

  it('puts the rate back after the stream is rebuilt, and holds the chrome while open', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO } })
    const video = await readyVideo()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Speed 1×' }))
    await user.click(screen.getByRole('menuitemradio', { name: '1.5×' }))
    expect(video.playbackRate).toBe(1.5)

    // A load resets the element's rate; the next metadata puts it back.
    video.playbackRate = 1
    fireEvent.loadedMetadata(video)
    expect(video.playbackRate).toBe(1.5)

    await user.click(screen.getByRole('button', { name: 'Speed 1.5×' }))
    vi.useFakeTimers()
    act(() => {
      fireEvent.pointerMove(window)
    })
    tick(5000)
    expect(screen.getByRole('group', { name: 'Player controls' })).toBeInTheDocument()
    expect(screen.getByRole('menu', { name: 'Playback speed' })).toBeInTheDocument()
  })
})

describe('Skip 1:25 (M22)', () => {
  it('jumps 85 seconds during the first five minutes, and is gone after them', async () => {
    renderPlayer({ [PLAY_PATH]: { body: { ...PLAY_INFO, resume_position: null } } })
    const video = await readyVideo()
    at(video, 100)

    const skip = screen.getByRole('button', { name: 'Skip 1:25' })
    expect(skip).toHaveAttribute('title', 'Jump 1 minute 25 seconds ahead')
    await userEvent.click(skip)
    expect(video.currentTime).toBe(185)

    at(video, 300)
    expect(screen.queryByRole('button', { name: 'Skip 1:25' })).not.toBeInTheDocument()
  })

  it('is not offered where 85 seconds ahead is past the end', async () => {
    const short: PlayInfo = { ...PLAY_INFO, resume_position: null, duration: 120 }
    renderPlayer({ [PLAY_PATH]: { body: short } })
    await waitFor(() => {
      expect(instances).toHaveLength(1)
    })
    const video = document.querySelector('video')
    if (video === null) throw new Error('no video')
    equipVideo(video, 120)
    fireEvent.loadedMetadata(video)
    at(video, 40)
    expect(screen.queryByRole('button', { name: 'Skip 1:25' })).not.toBeInTheDocument()
  })
})

describe('the end card’s countdown (FR-S5, M22)', () => {
  async function endWith(info: PlayInfo, extra: MockRoutes = {}) {
    const rendered = renderPlayer({
      [PLAY_PATH]: { body: info },
      [NEXT_PLAY]: { body: PLAY_INFO_EPISODE_2 },
      ...extra,
    })
    const video = await readyVideo()
    vi.useFakeTimers()
    act(() => {
      fireEvent.ended(video)
    })
    return { ...rendered, video }
  }

  it('counts ten seconds down when the media ends, then opens the next episode', async () => {
    const { router } = await endWith(PLAY_INFO_NEXT_READY)

    const card = screen.getByRole('group', { name: 'End of episode' })
    expect(within(card).getByText('Next in 10 s')).toBeInTheDocument()
    expect(card.querySelector('[data-testid="countdown-ring"]')).not.toBeNull()
    // The primary keeps its name: the countdown is said beside it.
    expect(within(card).getByRole('link', { name: 'Next episode' })).toBeInTheDocument()

    tick(1000)
    expect(within(card).getByText('Next in 9 s')).toBeInTheDocument()
    tick(8000)
    expect(within(card).getByText('Next in 1 s')).toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/watch/9001')

    tick(1000)
    expect(router.state.location.pathname).toBe('/watch/9002')
  })

  it('does not count at 1:30 left, only once the media has ended', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY } })
    const video = await readyVideo()
    at(video, 1350)
    const card = screen.getByRole('group', { name: 'End of episode' })
    expect(within(card).getByText('Up next')).toBeInTheDocument()
    expect(within(card).queryByText(/Next in/)).not.toBeInTheDocument()
  })

  it('is cancelled by Keep watching', async () => {
    const { router } = await endWith(PLAY_INFO_NEXT_READY)
    tick(3000)
    fireEvent.click(screen.getByRole('button', { name: 'Keep watching' }))
    tick(20_000)
    expect(screen.queryByRole('group', { name: 'End of episode' })).not.toBeInTheDocument()
    expect(router.state.location.pathname).toBe('/watch/9001')
  })

  it('is cancelled by Escape', async () => {
    const { router } = await endWith(PLAY_INFO_NEXT_READY)
    tick(2000)
    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' })
    })
    tick(20_000)
    expect(router.state.location.pathname).toBe('/watch/9001')
  })

  it('stops when the viewer plays again after the end', async () => {
    const { router, video } = await endWith(PLAY_INFO_NEXT_READY)
    tick(2000)
    act(() => {
      video.currentTime = 600
      void video.play()
    })
    tick(20_000)
    expect(router.state.location.pathname).toBe('/watch/9001')
    expect(screen.queryByText(/Next in/)).not.toBeInTheDocument()
  })

  const FETCHABLE: PlayInfo = {
    ...PLAY_INFO,
    resume_position: null,
    next: { id: 9002, number: 2, state: 'not_wanted', ready: false, fetchable: true },
  }
  const DEMAND = 'POST /api/episodes/9002/demand'

  it('never counts down to, or demands, a next episode that would have to be fetched', async () => {
    const { fetchMock, router } = await endWith(FETCHABLE, {
      [DEMAND]: { status: 202, body: { state: 'wanted' } },
    })
    const card = screen.getByRole('group', { name: 'End of episode' })
    expect(within(card).getByRole('button', { name: 'Next episode' })).toBeInTheDocument()
    expect(within(card).queryByText(/Next in/)).not.toBeInTheDocument()
    expect(card.querySelector('[data-testid="countdown-ring"]')).toBeNull()

    // However long the card sits there, the countdown is not a press.
    tick(60_000)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(requestsMade(fetchMock)).not.toContain(DEMAND)
    expect(router.state.location.pathname).toBe('/watch/9001')
  })

  it('still demands a fetchable next episode when Next is pressed', async () => {
    const { fetchMock, router } = await endWith(FETCHABLE, {
      [DEMAND]: { status: 202, body: { state: 'wanted' } },
    })
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Next episode' }))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(requestsMade(fetchMock)).toContain(DEMAND)
    expect(router.state.location.pathname).toBe('/watch/9002')
    expect(router.state.location.state).toEqual({ demanded: true })
  })

  it('counts down to a ready next episode and opens it, demanding nothing', async () => {
    const { fetchMock, router } = await endWith(PLAY_INFO_NEXT_READY)
    expect(screen.getByText('Next in 10 s')).toBeInTheDocument()
    tick(10_000)
    expect(router.state.location.pathname).toBe('/watch/9002')
    expect(router.state.location.state).toBeNull()
    expect(requestsMade(fetchMock).some((made) => made.endsWith('/demand'))).toBe(false)
  })

  it('never counts at a season’s end: Next season is offered with no countdown', async () => {
    const lastOfSeason: PlayInfo = {
      ...PLAY_INFO,
      resume_position: null,
      next: null,
      next_season: {
        anime_id: 77,
        title: 'Iruma-kun 3',
        list_state: 'active',
        episode: { id: 7701, number: 1, state: 'ready', ready: true, fetchable: false },
      },
    }
    const { router } = await endWith(lastOfSeason)
    const card = screen.getByRole('group', { name: 'End of episode' })
    expect(within(card).getByRole('link', { name: 'Next season' })).toBeInTheDocument()
    expect(within(card).queryByText(/Next in/)).not.toBeInTheDocument()
    expect(card.querySelector('[data-testid="countdown-ring"]')).toBeNull()
    tick(20_000)
    expect(router.state.location.pathname).toBe('/watch/9001')
  })

  it('never counts with no next episode, or one that cannot be had', async () => {
    await endWith({ ...PLAY_INFO, resume_position: null, next: null })
    expect(screen.getByText('This was the last episode')).toBeInTheDocument()
    expect(screen.queryByText(/Next in/)).not.toBeInTheDocument()
  })

  it('never counts after the last episode of a rewatch pass', async () => {
    const { router } = renderPlayer({
      [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY },
      [NEXT_PLAY]: { body: PLAY_INFO_EPISODE_2 },
      'POST /api/progress': {
        body: {
          completed: true,
          newly_completed: true,
          list_progress: null,
          rewatching: true,
          rewatch_ended: true,
        },
      },
    })
    const video = await readyVideo()
    // The completion mark's report ends the pass (FR-W7).
    act(() => {
      video.currentTime = 1300
      fireEvent.timeUpdate(video)
      fireEvent.pause(video)
    })
    expect(
      await screen.findByText('Rewatch finished. Your list was left as it was.'),
    ).toBeInTheDocument()

    vi.useFakeTimers()
    act(() => {
      fireEvent.ended(video)
    })
    const card = screen.getByRole('group', { name: 'End of episode' })
    // Next is still offered by hand; nothing counts down to it.
    expect(within(card).getByRole('link', { name: 'Next episode' })).toBeInTheDocument()
    expect(within(card).queryByText(/Next in/)).not.toBeInTheDocument()
    tick(20_000)
    expect(router.state.location.pathname).toBe('/watch/9001')
  })

  it('draws the ring without an animation under reduced motion', async () => {
    setReducedMotion(true)
    try {
      await endWith(PLAY_INFO_NEXT_READY)
      const ring = document.querySelector<SVGCircleElement>('[data-testid="countdown-ring"]')
      if (ring === null) throw new Error('no ring')
      expect(ring.style.animation).toBe('')
      const full = Number(ring.getAttribute('stroke-dasharray'))
      expect(Number.parseFloat(ring.style.strokeDashoffset)).toBe(0)
      tick(5000)
      // Half the time gone, half the ring: it steps with the seconds.
      expect(Number.parseFloat(ring.style.strokeDashoffset)).toBeCloseTo(full / 2)
    } finally {
      setReducedMotion(false)
    }
  })

  it('animates the ring over the countdown otherwise', async () => {
    await endWith(PLAY_INFO_NEXT_READY)
    const ring = document.querySelector<SVGCircleElement>('[data-testid="countdown-ring"]')
    expect(ring?.style.animation).toContain('arc-countdown 10s linear')
  })
})

describe('the chrome’s fade and slide (M22)', () => {
  it('fades and slides the bars out when idle, and back in on a sign of life', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO } }, { motion: true })
    await readyVideo()
    await flushMotion()

    const top = screen.getByTestId('player-top-bar')
    const bar = screen.getByRole('group', { name: 'Player controls' })
    expect(top.style.opacity).toBe('1')
    expect(bar.style.opacity).toBe('1')

    vi.useFakeTimers()
    act(() => {
      fireEvent.pointerMove(window)
    })
    tick(1700)
    await flushMotion()
    expect(bar.parentElement).toHaveAttribute('aria-hidden', 'true')
    expect(top.style.opacity).toBe('0')
    expect(top.style.transform).toBe('translateY(-8px)')
    expect(bar.style.opacity).toBe('0')
    expect(bar.style.transform).toBe('translateY(8px)')

    act(() => {
      fireEvent.pointerMove(window, { clientX: 300, clientY: 300 })
    })
    await flushMotion()
    expect(bar.parentElement).toHaveAttribute('aria-hidden', 'false')
    expect(top.style.opacity).toBe('1')
    expect(bar.style.opacity).toBe('1')
    expect(bar.style.transform).toBe('none')
  })

  it('jumps rather than animates under reduced motion', async () => {
    setReducedMotion(true)
    try {
      renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO } }, { motion: true })
      await readyVideo()
      const bar = screen.getByRole('group', { name: 'Player controls' })
      vi.useFakeTimers()
      act(() => {
        fireEvent.pointerMove(window)
      })
      tick(1700)
      // One frame, no tween: the end state at once.
      await flushMotion()
      expect(bar.style.opacity).toBe('0')
    } finally {
      setReducedMotion(false)
    }
  })

  it('gives every control in the chrome a 44 px target', async () => {
    renderPlayer({ [PLAY_PATH]: { body: { ...PLAY_INFO, subtitles: { lang: 'en' } } } })
    await readyVideo()
    const bar = screen.getByRole('group', { name: 'Player controls' })
    const transport = screen.getByTestId('player-transport')
    for (const control of [
      ...within(bar).getAllByRole('button'),
      ...within(transport).getAllByRole('button'),
      screen.getByRole('link', { name: 'Back to show' }),
    ]) {
      // h-11 (44 px) or larger: h-12, h-[52px], h-[72px].
      expect(control.className).toMatch(/(^|\s)h-(11|12|\[52px\]|\[72px\])(\s|$)/)
    }
  })
})

describe('subtitles and the new bottom block (FR-S11)', () => {
  /**
   * Lays the player out by hand (jsdom has no layout): a `height` px player
   * whose bottom block's top edge is `clearance` px above its bottom edge.
   */
  function layOut(height: number, clearance: number) {
    const video = document.querySelector('video')
    const root = video?.parentElement
    const bar = screen.getByRole('group', { name: 'Player controls', hidden: true })
    if (!(root instanceof HTMLElement)) throw new Error('no layout')
    const fixed = (element: HTMLElement, values: Record<string, number>) => {
      for (const [name, value] of Object.entries(values)) {
        Object.defineProperty(element, name, { configurable: true, get: () => value })
      }
    }
    fixed(root, { clientWidth: 1440, clientHeight: height, offsetHeight: height, offsetTop: 0 })
    fixed(bar, { offsetTop: height - clearance })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
  }

  it('lifts the cues above the bottom block while it shows, and lets them down when it hides', async () => {
    renderPlayer(
      { [PLAY_PATH]: { body: { ...PLAY_INFO, subtitles: { lang: 'en' } } } },
      {
        motion: true,
      },
    )
    await readyVideo()
    const hls = instances[0]
    if (hls === undefined) throw new Error('no hls.js instance')
    act(() => {
      hls.subtitleTracks = [{ default: true }]
      hls.emit(Events.SUBTITLE_TRACKS_UPDATED, {})
    })
    await flushMotion()
    layOut(900, 118)

    const stack = screen.getByTestId('subtitles-bottom')
    // The block's 118 px plus the 12 px gap.
    expect(stack.style.transform).toBe('translateY(-130px)')

    vi.useFakeTimers()
    act(() => {
      fireEvent.pointerMove(window)
    })
    tick(1700)
    await flushMotion()
    // The block slid away (a transform) and the cues came down.
    expect(
      screen.getByRole('group', { name: 'Player controls', hidden: true }).style.transform,
    ).toBe('translateY(8px)')
    expect(stack.style.transform).toBe('translateY(0px)')

    act(() => {
      fireEvent.pointerMove(window, { clientX: 5, clientY: 5 })
    })
    await flushMotion()
    expect(stack.style.transform).toBe('translateY(-130px)')
  })

  it('puts the toasts and the end card above the measured block', async () => {
    renderPlayer({
      [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY },
      'POST /api/progress': { body: { completed: true, newly_completed: true, list_progress: 1 } },
    })
    const video = await readyVideo()
    const container = video.closest('.fixed')
    if (!(container instanceof HTMLElement)) throw new Error('no player container')
    Object.defineProperty(container, 'offsetHeight', { configurable: true, get: () => 900 })
    layOut(900, 118)

    act(() => {
      fireEvent.ended(video)
    })
    const card = screen.getByRole('group', { name: 'End of episode' })
    expect(card.style.bottom).toBe('134px')
  })
})
