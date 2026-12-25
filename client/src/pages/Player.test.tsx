import { QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from 'vitest'
import type { PlayInfo } from '@/lib/playback'
import { createQueryClient } from '@/lib/queryClient'
import { Player } from '@/pages/Player'
import {
  FRIEREN,
  PLAY_INFO,
  PLAY_INFO_EPISODE_2,
  PLAY_INFO_LAST,
  PLAY_INFO_NEXT_READY,
  READY_RENDITION,
} from '@/test/animeFixtures'
import { jsonBodyOf, mockApi, requestsMade, TEST_USER, type MockRoutes } from '@/test/apiMock'
import FakeHls, { Events, instances, resetHls } from '@/test/hlsMock'

vi.mock('hls.js', async () => await import('@/test/hlsMock'))

const EPISODE_ID = 9001
const PLAY_PATH = `GET /api/episodes/${String(EPISODE_ID)}/play`
const PROGRESS_PATH = 'POST /api/progress'
const PROGRESS_RESULT = { completed: false, newly_completed: false, list_progress: null }
const PROGRESS_UNSAVED = 'Progress isn’t being saved — check your connection.'
const MARKED_WATCHED = 'Marked as watched'

function renderPlayer(routes: MockRoutes = { [PLAY_PATH]: { body: PLAY_INFO } }) {
  const fetchMock = mockApi({
    'GET /api/auth/me': { body: TEST_USER },
    'POST /api/progress': { body: PROGRESS_RESULT },
    ...routes,
  })
  const router = createMemoryRouter(
    [
      { path: '/watch/:episodeId', element: <Player /> },
      { path: '/anime/:id', element: <p>show page</p> },
      { path: '/', element: <p>home</p> },
    ],
    { initialEntries: [`/watch/${String(EPISODE_ID)}`] },
  )
  const view = render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return { fetchMock, view }
}

/**
 * What the browser's autoplay policy does with `play()` (owner, 2026-09-17).
 * `muted-only` is the common desktop case: sound needs a gesture, silence does
 * not. `blocked` is the strict one, where nothing plays until something is
 * pressed.
 */
type AutoplayPolicy = 'allowed' | 'muted-only' | 'blocked'

/**
 * The `play()` mock the most recent `equipVideo` installed, so a test can
 * count the attempts — "never loop the retries" is a claim about that count.
 */
let playMock: Mock<() => Promise<void>> | null = null

function playAttempts(): number {
  return playMock?.mock.calls.length ?? 0
}

/**
 * jsdom's media element is inert: `play`, `pause` and setting `currentTime`
 * are all unimplemented, and `duration` is NaN. These own properties shadow
 * the prototype so the shortcuts and the resume have something real to move.
 */
function equipVideo(
  video: HTMLVideoElement,
  duration = 1436.8,
  policy: AutoplayPolicy = 'allowed',
): void {
  let paused = true
  let currentTime = 0
  let muted = false
  let playbackRate = 1

  // A rejected promise is exactly what a browser hands back when its autoplay
  // policy says no, and the name is the one Chrome and Safari both use.
  const play = vi.fn((): Promise<void> => {
    if (policy === 'blocked' || (policy === 'muted-only' && !muted)) {
      return Promise.reject(new Error('NotAllowedError'))
    }
    paused = false
    fireEvent.play(video)
    return Promise.resolve()
  })
  playMock = play

  Object.defineProperties(video, {
    paused: { configurable: true, get: () => paused },
    playbackRate: {
      configurable: true,
      get: () => playbackRate,
      set: (value: number) => {
        playbackRate = value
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
    muted: {
      configurable: true,
      get: () => muted,
      set: (value: boolean) => {
        muted = value
      },
    },
    play: { configurable: true, value: play },
    pause: {
      configurable: true,
      value: () => {
        paused = true
        fireEvent.pause(video)
      },
    },
  })
}

/** Waits for the lazy `import('hls.js')` to land, then returns the video. */
async function readyVideo(
  equip = true,
  policy: AutoplayPolicy = 'allowed',
): Promise<HTMLVideoElement> {
  await waitFor(() => {
    expect(instances).toHaveLength(1)
  })
  const video = document.querySelector('video')
  if (video === null) throw new Error('no video element rendered')
  if (equip) equipVideo(video, 1436.8, policy)
  return video
}

/**
 * `loadedmetadata`, and everything the page does in answer to it — the resume
 * seek and then the autoplay attempts, which are promises, so the act has to
 * be an async one or the muted retry lands after the assertions.
 */
async function loadMetadata(video: HTMLVideoElement): Promise<void> {
  await act(async () => {
    fireEvent.loadedMetadata(video)
    // Two hops, one per attempt: the refused audible one and the muted retry.
    await Promise.resolve()
    await Promise.resolve()
  })
}

/** Moves the playhead and lets the page see it, as a tick of playback would. */
function seekTo(video: HTMLVideoElement, position: number): void {
  video.currentTime = position
  fireEvent.timeUpdate(video)
}

/**
 * One forced progress write at `position`. `pause` bypasses the reporter's
 * minimum gap, so this is exactly one report — the one the server can answer
 * with `newly_completed`.
 */
function completeAt(video: HTMLVideoElement, position: number): void {
  seekTo(video, position)
  fireEvent.pause(video)
}

/** Every number in an SVG path, in the order it is written. */
function numbersIn(path: string): number[] {
  return (path.match(/-?\d*\.?\d+/g) ?? []).map(Number)
}

/**
 * The two things the native-vs-hls.js decision reads, neither of which jsdom
 * has an honest answer for: it never defines `MediaSource`, and its
 * `canPlayType` always says `''`. Restored in `afterEach`.
 */
let canPlayTypeSpy: MockInstance<HTMLMediaElement['canPlayType']> | null = null

function stubBrowserSupport(answer: CanPlayTypeResult, mediaSource: boolean): void {
  canPlayTypeSpy = vi
    .spyOn(window.HTMLMediaElement.prototype, 'canPlayType')
    .mockReturnValue(answer)
  vi.stubGlobal('MediaSource', mediaSource ? class FakeMediaSource {} : undefined)
}

/**
 * jsdom implements no Fullscreen API whatever — no `requestFullscreen`, no
 * `exitFullscreen`, and a `fullscreenElement` that cannot be moved — so both
 * halves of the toggle and the state the page reads back are installed by hand
 * and taken off again in `afterEach`.
 */
let fullscreenStubbed = false

function stubFullscreen(refuse = false): {
  request: ReturnType<typeof vi.fn>
  exit: ReturnType<typeof vi.fn>
} {
  const request = vi.fn(() =>
    refuse ? Promise.reject(new TypeError('not allowed')) : Promise.resolve(),
  )
  const exit = vi.fn(() => Promise.resolve())
  Object.defineProperty(Element.prototype, 'requestFullscreen', {
    configurable: true,
    writable: true,
    value: request,
  })
  Object.defineProperty(document, 'exitFullscreen', {
    configurable: true,
    writable: true,
    value: exit,
  })
  fullscreenStubbed = true
  return { request, exit }
}

/** What the browser would tell the page after it entered or left fullscreen. */
function enterFullscreen(): void {
  Object.defineProperty(document, 'fullscreenElement', {
    configurable: true,
    writable: true,
    value: document.body,
  })
  fireEvent(document, new Event('fullscreenchange'))
}

/**
 * Safari's prefixed API on its own, the way an older WebKit offers it: no
 * standard request at all, and calls that return nothing.
 */
function stubPrefixedFullscreen(): {
  request: ReturnType<typeof vi.fn>
  exit: ReturnType<typeof vi.fn>
} {
  const request = vi.fn(() => undefined)
  const exit = vi.fn(() => undefined)
  Object.defineProperty(Element.prototype, 'webkitRequestFullscreen', {
    configurable: true,
    writable: true,
    value: request,
  })
  Object.defineProperty(document, 'webkitExitFullscreen', {
    configurable: true,
    writable: true,
    value: exit,
  })
  fullscreenStubbed = true
  return { request, exit }
}

function setPrefixedFullscreenElement(element: Element | null): void {
  Object.defineProperty(document, 'webkitFullscreenElement', {
    configurable: true,
    writable: true,
    value: element,
  })
  fireEvent(document, new Event('webkitfullscreenchange'))
}

beforeEach(() => {
  resetHls()
  playMock = null
})

afterEach(() => {
  canPlayTypeSpy?.mockRestore()
  canPlayTypeSpy = null
  if (fullscreenStubbed) {
    Reflect.deleteProperty(Element.prototype, 'requestFullscreen')
    Reflect.deleteProperty(document, 'exitFullscreen')
    Reflect.deleteProperty(document, 'fullscreenElement')
    Reflect.deleteProperty(Element.prototype, 'webkitRequestFullscreen')
    Reflect.deleteProperty(document, 'webkitExitFullscreen')
    Reflect.deleteProperty(document, 'webkitFullscreenElement')
    fullscreenStubbed = false
  }
  vi.unstubAllGlobals()
})

describe('Player', () => {
  it('mounts hls.js on the playlist the server named, with credentials (FR-S1)', async () => {
    renderPlayer()

    await readyVideo(false)
    const hls = instances[0]
    expect(hls?.loadSource).toHaveBeenCalledExactlyOnceWith(PLAY_INFO.playlist_url)
    expect(hls?.attachMedia).toHaveBeenCalledTimes(1)

    // Playlists and segments sit behind the session cookie (spec §5.4).
    const xhr = { withCredentials: false } as XMLHttpRequest
    hls?.config.xhrSetup?.(xhr, PLAY_INFO.playlist_url ?? '')
    expect(xhr.withCredentials).toBe(true)
  })

  /**
   * The native path is for the browser that has no Media Source Extensions at
   * all (iOS Safari): it gets the playlist as a `src` and hls.js is never even
   * fetched, which is the whole point of importing it lazily.
   */
  it('hands a browser with no MediaSource the playlist itself, without hls.js', async () => {
    stubBrowserSupport('probably', false)
    renderPlayer()

    const video = await screen.findByLabelText(`${FRIEREN.title.preferred} — Episode 1`)
    expect(video).toHaveAttribute('src', PLAY_INFO.playlist_url)
    expect(instances).toHaveLength(0)
  })

  /**
   * Chrome answers `'maybe'` for the playlist mime and then cannot play one,
   * so `canPlayType` must not be allowed to win where MSE exists — believing
   * it left the player on a spinner forever.
   */
  it('uses hls.js where MediaSource exists, whatever canPlayType claims', async () => {
    stubBrowserSupport('maybe', true)
    renderPlayer()

    await readyVideo(false)
    expect(instances[0]?.loadSource).toHaveBeenCalledExactlyOnceWith(PLAY_INFO.playlist_url)
    // Nothing was handed to the element directly; hls.js feeds it.
    expect(document.querySelector('video')).not.toHaveAttribute('src')
  })

  it('says so when hls.js cannot run here either', async () => {
    FakeHls.isSupported.mockReturnValue(false)
    renderPlayer()

    expect(await screen.findByText('This browser cannot play HLS.')).toBeInTheDocument()
    expect(instances).toHaveLength(0)
  })

  it('shows the show, the episode and the neighbours it can offer', async () => {
    renderPlayer()

    expect(
      await screen.findByRole('heading', { name: FRIEREN.title.preferred }),
    ).toBeInTheDocument()
    expect(screen.getByText('Episode 1')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to show' })).toHaveAttribute(
      'href',
      `/anime/${String(FRIEREN.id)}`,
    )
    // There is no previous episode: the arrow is still there, dimmed, rather
    // than the bar changing width between episodes.
    const previous = screen.getByRole('button', { name: 'Previous episode' })
    expect(previous).toBeDisabled()
    expect(previous).toHaveAttribute('title', 'No previous episode')
    // The next one exists but is still being prepared: shown, disabled, explained.
    const next = screen.getByRole('button', { name: 'Next episode 2' })
    expect(next).toBeDisabled()
    expect(next).toHaveAttribute('title', 'Episode 2 isn’t ready yet')
  })

  it('gives the video an accessible name naming show and episode', async () => {
    renderPlayer()

    const labelled = await screen.findByLabelText(`${FRIEREN.title.preferred} — Episode 1`)
    expect(labelled.tagName).toBe('VIDEO')
  })

  it('links a ready next episode straight to its own player page', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY } })

    expect(await screen.findByRole('link', { name: 'Next episode 2' })).toHaveAttribute(
      'href',
      '/watch/9002',
    )
  })

  it('resumes where the viewer left off and says that it did (FR-S2)', async () => {
    renderPlayer()

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)

    expect(video.currentTime).toBe(PLAY_INFO.resume_position)
    expect(await screen.findByText('Resumed from 12:34')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText('Resumed from 12:34')).not.toBeInTheDocument()
  })

  /**
   * The notice is a receipt for something that already happened, so it does not
   * wait to be acknowledged: five seconds and it goes on its own (owner,
   * 2026-09-12). Dismiss, tested above, is still the way to have it sooner.
   */
  it('takes the resume notice away after five seconds on its own (FR-S2)', async () => {
    renderPlayer()

    const video = await readyVideo()

    vi.useFakeTimers()
    try {
      act(() => {
        fireEvent.loadedMetadata(video)
      })
      expect(screen.getByText('Resumed from 12:34')).toBeInTheDocument()

      // Still up just short of the five seconds: it is a pause, not a blink.
      act(() => {
        vi.advanceTimersByTime(4500)
      })
      expect(screen.getByText('Resumed from 12:34')).toBeInTheDocument()

      act(() => {
        vi.advanceTimersByTime(600)
      })
      expect(screen.queryByText('Resumed from 12:34')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not resume when there is nothing to resume from', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO_LAST } })

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)

    expect(video.currentTime).toBe(0)
    expect(screen.queryByText(/^Resumed from/)).not.toBeInTheDocument()
  })

  it('leaves a position past 95 % of the episode alone (FR-S2)', async () => {
    const nearlyDone: PlayInfo = { ...PLAY_INFO, resume_position: 1420 }
    renderPlayer({ [PLAY_PATH]: { body: nearlyDone } })

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)

    expect(video.currentTime).toBe(0)
  })

  it('answers the keyboard from the page, not only from the video (FR-S6)', async () => {
    renderPlayer()

    const video = await readyVideo()
    expect(video.paused).toBe(true)

    fireEvent.keyDown(window, { key: ' ' })
    expect(video.paused).toBe(false)
    fireEvent.keyDown(window, { key: ' ' })
    expect(video.paused).toBe(true)

    video.currentTime = 100
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(video.currentTime).toBe(105)
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    expect(video.currentTime).toBe(100)

    // Never below zero, however many times the viewer holds the key.
    video.currentTime = 2
    fireEvent.keyDown(window, { key: 'ArrowLeft' })
    expect(video.currentTime).toBe(0)

    expect(video.muted).toBe(false)
    fireEvent.keyDown(window, { key: 'm' })
    expect(video.muted).toBe(true)
  })

  it('reports the position on pause (FR-S3)', async () => {
    const { fetchMock } = renderPlayer()

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)
    video.currentTime = 900
    fireEvent.timeUpdate(video)
    fireEvent.pause(video)

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('POST /api/progress')
    })
    // The *last* write, not the first: since the page autoplays (owner,
    // 2026-09-17) the resumed position is reported when playback starts, so
    // the pause is the second report rather than the only one.
    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')
    expect(jsonBodyOf(posts.at(-1)?.[1])).toEqual({
      episode_id: EPISODE_ID,
      position_s: 900,
      duration_s: 1436.8,
    })
  })

  it('offers the next episode when the current one ends (FR-S5)', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY } })

    const video = await readyVideo()
    fireEvent.ended(video)

    expect(await screen.findByText('Next: Episode 2')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Next episode' })).toHaveAttribute(
      'href',
      '/watch/9002',
    )
    // The header keeps its own way back; the card carries a second one.
    expect(screen.getByRole('link', { name: 'Back to show' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to the show' })).toHaveAttribute(
      'href',
      `/anime/${String(FRIEREN.id)}`,
    )
    expect(screen.getByRole('button', { name: 'Keep watching' })).toBeInTheDocument()
  })

  it('names the next episode without offering it when it is not ready', async () => {
    renderPlayer()

    const video = await readyVideo()
    fireEvent.ended(video)

    // The line says why there is nothing to press; no dead button is drawn
    // under a sentence that has already explained itself.
    expect(await screen.findByText('Episode 2 isn’t ready yet')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Next episode' })).not.toBeInTheDocument()
    expect(
      within(screen.getByRole('group', { name: 'End of episode' })).queryByRole('button', {
        name: 'Next episode',
      }),
    ).not.toBeInTheDocument()
  })

  it('says so when there is no next episode', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO_LAST } })

    const video = await readyVideo()
    fireEvent.ended(video)

    expect(await screen.findByText('This was the last episode')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Next episode' })).not.toBeInTheDocument()
  })

  /**
   * The two moments, as the owner drew them on 2026-09-17. Crossing the
   * completion mark is bookkeeping and gets a receipt; the *end* of the
   * episode is the decision and gets the card. They used to be one moment, and
   * the card arrived ten minutes early.
   */
  it('rewatch_ended toast: says the pass finished and the list was left alone (FR-W7)', async () => {
    renderPlayer({
      [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY },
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
    fireEvent.loadedMetadata(video)
    completeAt(video, 1300)

    expect(
      await screen.findByText('Rewatch finished. Your list was left as it was.'),
    ).toBeInTheDocument()
    expect(screen.queryByText(MARKED_WATCHED)).not.toBeInTheDocument()
  })

  it('no "Marked as watched" toast when rewatching (FR-W7)', async () => {
    const { fetchMock } = renderPlayer({
      [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY },
      'POST /api/progress': {
        body: {
          completed: true,
          newly_completed: true,
          list_progress: null,
          rewatching: true,
          rewatch_ended: false,
        },
      },
    })

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)
    completeAt(video, 1300)
    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(PROGRESS_PATH)
    })

    expect(screen.queryByText(MARKED_WATCHED)).not.toBeInTheDocument()
    // And nothing else was written: a pass touches no list (FR-W7 item 2).
    expect(requestsMade(fetchMock).filter((made) => made.startsWith('PUT /api/list'))).toEqual([])
  })

  it('shows a toast, and no card, when the server calls the episode complete (FR-S4)', async () => {
    renderPlayer({
      [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY },
      'POST /api/progress': {
        body: { completed: true, newly_completed: true, list_progress: 1 },
      },
    })

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)
    // Past 90 % of 1436.8 s (1293.1) and still 2:16 short of the end, so this
    // is the completion mark and nothing else.
    completeAt(video, 1300)

    expect(await screen.findByText(MARKED_WATCHED)).toBeInTheDocument()
    expect(screen.queryByText('Next: Episode 2')).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'End of episode' })).not.toBeInTheDocument()
  })

  it('raises the completion toast once, and takes it away after four seconds', async () => {
    renderPlayer({
      [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY },
      'POST /api/progress': {
        body: { completed: true, newly_completed: true, list_progress: 1 },
      },
    })

    const video = await readyVideo()

    // The clock has to be fake before the report lands, or the four seconds
    // are armed against the real one and cannot be wound on.
    vi.useFakeTimers()
    try {
      completeAt(video, 1300)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50)
      })
      // Once, not once per tick: the server calls a completion new exactly
      // once per (user, episode).
      expect(screen.getAllByText(MARKED_WATCHED)).toHaveLength(1)
      seekTo(video, 1305)
      expect(screen.getAllByText(MARKED_WATCHED)).toHaveLength(1)

      // Still up just short of the four seconds: a receipt, not a blink.
      act(() => {
        vi.advanceTimersByTime(3500)
      })
      expect(screen.getByText(MARKED_WATCHED)).toBeInTheDocument()

      act(() => {
        vi.advanceTimersByTime(600)
      })
      expect(screen.queryByText(MARKED_WATCHED)).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  /**
   * A rewatch crosses the same mark and must say nothing: `newly_completed` is
   * the server's once-per-(user, episode) answer (architecture §5.4a), so the
   * second time through it is false and there is nothing to announce.
   */
  it('says nothing when a rewatch crosses the mark again (FR-S4)', async () => {
    const rewatch: PlayInfo = {
      ...PLAY_INFO_NEXT_READY,
      episode: { ...PLAY_INFO_NEXT_READY.episode, watched: true, watched_source: 'arc' },
    }
    const { fetchMock } = renderPlayer({
      [PLAY_PATH]: { body: rewatch },
      'POST /api/progress': {
        body: { completed: true, newly_completed: false, list_progress: null },
      },
    })

    const video = await readyVideo()
    completeAt(video, 1300)
    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(PROGRESS_PATH)
    })

    expect(screen.queryByText(MARKED_WATCHED)).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'End of episode' })).not.toBeInTheDocument()
  })

  it('brings the card up with a minute and a half left, not at the mark', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY } })

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)

    // 2:16 left: past the completion mark, and still the middle of the episode.
    seekTo(video, 1300)
    expect(screen.queryByRole('group', { name: 'End of episode' })).not.toBeInTheDocument()

    // 1:29 left.
    seekTo(video, 1348)
    expect(await screen.findByRole('group', { name: 'End of episode' })).toBeInTheDocument()
    expect(screen.getByText('Next: Episode 2')).toBeInTheDocument()
  })

  it('puts the card away on Keep watching and does not bring it back', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY } })

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)
    seekTo(video, 1350)
    await screen.findByRole('group', { name: 'End of episode' })

    await userEvent.click(screen.getByRole('button', { name: 'Keep watching' }))
    expect(screen.queryByRole('group', { name: 'End of episode' })).not.toBeInTheDocument()

    // The next tick is deeper into the window, and the media then ends: the
    // viewer has said no once and is not asked again this playback.
    seekTo(video, 1400)
    expect(screen.queryByRole('group', { name: 'End of episode' })).not.toBeInTheDocument()
    fireEvent.ended(video)
    expect(screen.queryByRole('group', { name: 'End of episode' })).not.toBeInTheDocument()
  })

  it('reads Escape as Keep watching', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY } })

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)
    seekTo(video, 1350)
    await screen.findByRole('group', { name: 'End of episode' })

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByRole('group', { name: 'End of episode' })).not.toBeInTheDocument()
    })

    seekTo(video, 1400)
    expect(screen.queryByRole('group', { name: 'End of episode' })).not.toBeInTheDocument()
  })

  /** The card is a card, not a modal: the window shortcuts still answer. */
  it('leaves the playback shortcuts working while the card is up (FR-S6)', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY } })

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)
    seekTo(video, 1350)
    await screen.findByRole('group', { name: 'End of episode' })

    // Nothing inside the card took focus away from the page.
    expect(document.activeElement).toBe(document.body)

    // The episode is already running (the page autoplays), so the proof that
    // space reached the page rather than a button in the card is that it
    // moved playback — both ways.
    expect(video.paused).toBe(false)
    fireEvent.keyDown(window, { key: ' ' })
    expect(video.paused).toBe(true)
    fireEvent.keyDown(window, { key: ' ' })
    expect(video.paused).toBe(false)
  })

  it('leaves for the show page from the card', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY } })

    const video = await readyVideo()
    fireEvent.ended(video)
    await screen.findByRole('group', { name: 'End of episode' })

    await userEvent.click(screen.getByRole('link', { name: 'Back to the show' }))
    expect(await screen.findByText('show page')).toBeInTheDocument()
  })

  it('goes to the next episode from the card', async () => {
    const { fetchMock } = renderPlayer({
      [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY },
      'GET /api/episodes/9002/play': { body: PLAY_INFO_EPISODE_2 },
    })

    const video = await readyVideo()
    fireEvent.ended(video)
    await screen.findByRole('group', { name: 'End of episode' })

    await userEvent.click(screen.getByRole('link', { name: 'Next episode' }))
    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('GET /api/episodes/9002/play')
    })
    // A fresh page for the new episode: no card carried over from the old one.
    expect(await screen.findByText('Episode 2')).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'End of episode' })).not.toBeInTheDocument()
  })

  /**
   * Both the receipt and the card live inside the element the page asks the
   * browser to make fullscreen; anywhere else they would be invisible for the
   * one mode in which an episode is most likely to be watched to the end.
   */
  it('renders the toast and the card inside the fullscreen element', async () => {
    const { request } = stubFullscreen()
    renderPlayer({
      [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY },
      'POST /api/progress': {
        body: { completed: true, newly_completed: true, list_progress: 1 },
      },
    })

    const video = await readyVideo()
    await userEvent.click(screen.getByRole('button', { name: 'Fullscreen' }))
    const root = request.mock.instances[0] as HTMLElement | undefined
    if (root === undefined) throw new Error('nothing was asked to go fullscreen')

    completeAt(video, 1300)
    expect(root.contains(await screen.findByText(MARKED_WATCHED))).toBe(true)

    fireEvent.ended(video)
    expect(root.contains(await screen.findByRole('group', { name: 'End of episode' }))).toBe(true)
  })

  it('surfaces a fatal hls error with a way to try again', async () => {
    renderPlayer()

    await readyVideo(false)
    const hls = instances[0]
    fireEvent.pause(document.querySelector('video') as HTMLVideoElement)
    hls?.emit(Events.ERROR, { fatal: true, type: 'networkError' })

    const alerts = await screen.findAllByRole('alert')
    expect(alerts.some((node) => node.textContent?.includes('Playback stopped'))).toBe(true)

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => {
      expect(instances).toHaveLength(2)
    })
    expect(hls?.destroy).toHaveBeenCalled()
  })

  it('puts a recovered stream back where the viewer was, not at zero', async () => {
    renderPlayer()

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)
    expect(video.currentTime).toBe(PLAY_INFO.resume_position)

    video.currentTime = 900
    fireEvent.timeUpdate(video)

    instances[0]?.emit(Events.ERROR, { fatal: true, type: 'networkError' })
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    await waitFor(() => {
      expect(instances).toHaveLength(2)
    })

    // The rebuilt stream comes back at the start; the page must not accept it.
    video.currentTime = 0
    fireEvent.loadedMetadata(video)
    expect(video.currentTime).toBe(900)
  })

  /**
   * The play call carries the resume position, so a cached one is wrong the
   * moment the viewer comes back from another episode (they may have watched
   * more of this one, or the same one, since).
   */
  it('re-reads the play info when the viewer returns to an episode', async () => {
    const { fetchMock } = renderPlayer({
      [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY },
      'GET /api/episodes/9002/play': { body: PLAY_INFO_EPISODE_2 },
    })

    await userEvent.click(await screen.findByRole('link', { name: 'Next episode 2' }))
    await userEvent.click(await screen.findByRole('link', { name: 'Previous episode 1' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock).filter((path) => path === PLAY_PATH)).toHaveLength(2)
    })
  })

  it('tells the viewer the episode is not ready when the server says 404', async () => {
    renderPlayer({ [PLAY_PATH]: { status: 404, body: { detail: 'episode not ready' } } })

    expect(await screen.findByRole('heading', { name: 'Episode not ready' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to home' })).toHaveAttribute('href', '/')
    expect(document.querySelector('video')).toBeNull()
  })

  it('offers a retry when the play info could not be loaded at all', async () => {
    const { fetchMock } = renderPlayer({ [PLAY_PATH]: { status: 500, body: { detail: 'boom' } } })

    expect(
      await screen.findByRole('heading', { name: 'Could not load this episode' }),
    ).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock).filter((path) => path === PLAY_PATH)).toHaveLength(2)
    })
  })

  it('does not call the API for a non-numeric episode id', () => {
    const fetchMock = mockApi({ 'GET /api/auth/me': { body: TEST_USER } })
    const router = createMemoryRouter([{ path: '/watch/:episodeId', element: <Player /> }], {
      initialEntries: ['/watch/nope'],
    })
    render(
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    )

    expect(screen.getByRole('heading', { name: 'Episode not ready' })).toBeInTheDocument()
    expect(requestsMade(fetchMock)).not.toContain('GET /api/episodes/NaN/play')
  })

  it('destroys the hls instance when the page goes away', async () => {
    const { view } = renderPlayer()

    await readyVideo(false)
    view.unmount()

    expect(instances[0]?.destroy).toHaveBeenCalledTimes(1)
  })
})

/**
 * The controls the page draws itself (M15). The native ones are gone, so each
 * of these is now the only way a mouse reaches something the keyboard already
 * had — and each of them has to move the media element, not a copy of its
 * state held beside it.
 */
describe('Player controls', () => {
  /** The bar, or null once it has taken itself out of the accessibility tree. */
  function controlBar(): HTMLElement | null {
    return screen.queryByRole('group', { name: 'Player controls' })
  }

  it('draws no native controls: the page is the chrome', async () => {
    renderPlayer()

    const video = await readyVideo(false)
    expect(video).not.toHaveAttribute('controls')
    expect(controlBar()).toBeInTheDocument()
  })

  it('plays and pauses the media element', async () => {
    renderPlayer()

    const video = await readyVideo()
    const button = screen.getByRole('button', { name: 'Play or pause' })

    await userEvent.click(button)
    expect(video.paused).toBe(false)
    await userEvent.click(button)
    expect(video.paused).toBe(true)
  })

  it('moves the playhead by ten seconds, and never past the ends', async () => {
    renderPlayer()

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)
    video.currentTime = 100

    await userEvent.click(screen.getByRole('button', { name: 'Forward 10 seconds' }))
    expect(video.currentTime).toBe(110)
    await userEvent.click(screen.getByRole('button', { name: 'Back 10 seconds' }))
    expect(video.currentTime).toBe(100)

    video.currentTime = 4
    await userEvent.click(screen.getByRole('button', { name: 'Back 10 seconds' }))
    expect(video.currentTime).toBe(0)
  })

  /**
   * The owner's sign-off pass took both chips off the bar: mute kept its
   * keyboard shortcut, which is the way anyone actually reaches it, and lost
   * the chip that was taking up a third of the row. The second pass took the
   * two `± 10s` text chips as well — the jump is a round arrow with the number
   * inside it. M22 brought speed back, as a menu (spec §5 Player), and that
   * pill's "1×" is the only rate written on the bar.
   */
  it('offers a speed menu, and no volume or text chips', async () => {
    renderPlayer()

    await readyVideo()
    expect(screen.getByRole('button', { name: /speed/i })).toHaveTextContent('1×')
    expect(screen.queryByRole('button', { name: /volume/i })).not.toBeInTheDocument()
    expect(screen.getAllByText(/×/)).toHaveLength(1)
    expect(screen.queryByRole('button', { name: '+ 10s' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '− 10s' })).not.toBeInTheDocument()
    expect(screen.queryByText(/10s/)).not.toBeInTheDocument()
  })

  /**
   * The hint line is off the screen — it was a permanent row of text sitting on
   * top of burned-in subtitles — but nothing about it is lost: it hangs off the
   * play button, which is where a viewer looking for the transport already is.
   */
  it('keeps the shortcuts in the play button’s tooltip, not on the bar', async () => {
    renderPlayer()

    await readyVideo()

    expect(screen.queryByText('Space · ← → 5s · F · M')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Play or pause' })).toHaveAttribute(
      'title',
      'Play · Space · ← → 5s · F · M',
    )
  })

  it('still mutes from the keyboard with no chip to show for it', async () => {
    renderPlayer()

    const video = await readyVideo()
    expect(video.muted).toBe(false)

    fireEvent.keyDown(window, { key: 'm' })
    expect(video.muted).toBe(true)
    fireEvent.keyDown(window, { key: 'M' })
    expect(video.muted).toBe(false)
  })

  it('seeks to where the scrubber was clicked', async () => {
    renderPlayer()

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)

    const track = screen.getByRole('slider', { name: 'Seek' })
    // jsdom lays nothing out, so the track has to be told how wide it is.
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      width: 200,
    } as DOMRect)

    fireEvent.pointerDown(track, { clientX: 50 })
    expect(video.currentTime).toBeCloseTo(1436.8 * 0.25)
    expect(track).toHaveAttribute('aria-valuenow', String(Math.round(1436.8 * 0.25)))
  })

  it('answers Home and End as the ends of the episode (FR-S6)', async () => {
    renderPlayer()

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)

    fireEvent.keyDown(window, { key: 'End' })
    expect(video.currentTime).toBe(1436.8)
    fireEvent.keyDown(window, { key: 'Home' })
    expect(video.currentTime).toBe(0)
  })

  it('shows how far in and how far left', async () => {
    renderPlayer()

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)
    video.currentTime = 600
    fireEvent.timeUpdate(video)

    expect(screen.getByText('10:00')).toBeInTheDocument()
    expect(screen.getByText('-13:56')).toBeInTheDocument()
  })

  /**
   * A second and a half, and the mouse pointer goes with the bar: the owner's
   * complaint was that the chrome sits on top of the picture — and on the
   * subtitles burned into it — that it is there to serve. Nothing hides while
   * the video is paused.
   */
  it('gets out of the way after a second and a half, cursor and all', async () => {
    renderPlayer()

    const video = await readyVideo()
    const surface = video.parentElement
    expect(controlBar()).toBeInTheDocument()
    expect(surface).not.toHaveClass('cursor-none')

    vi.useFakeTimers()
    try {
      act(() => {
        void video.play()
      })
      // Still up at a second: the wait is shorter than it was, not none.
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(controlBar()).toBeInTheDocument()

      act(() => {
        vi.advanceTimersByTime(700)
      })
      expect(controlBar()).toBeNull()
      expect(surface).toHaveClass('cursor-none')

      act(() => {
        fireEvent.pointerMove(window, { clientX: 10, clientY: 10 })
      })
      expect(controlBar()).toBeInTheDocument()
      expect(surface).not.toHaveClass('cursor-none')

      // A pause is a sign of a person, so the bar comes back — and then the
      // same timer takes it away again, because pausing is not a request to
      // keep it (owner, 2026-09-12).
      act(() => {
        video.pause()
      })
      expect(controlBar()).toBeInTheDocument()
      expect(surface).not.toHaveClass('cursor-none')

      act(() => {
        vi.advanceTimersByTime(1700)
      })
      expect(controlBar()).toBeNull()
      expect(surface).toHaveClass('cursor-none')
    } finally {
      vi.useRealTimers()
    }
  })

  /**
   * The timer is about the pointer, not about playback (owner, 2026-09-12).
   * Someone who pauses on a frame to read a sign in the background wants the
   * bar off the picture exactly as much as someone watching does, and one wave
   * of the mouse brings it back — so being wrong costs nothing.
   */
  it('hides while paused too, once the pointer has been still', async () => {
    renderPlayer()

    const video = await readyVideo()
    const surface = video.parentElement
    expect(controlBar()).toBeInTheDocument()

    vi.useFakeTimers()
    try {
      // The mouse moves, as it must have done for the bar to be up at all…
      act(() => {
        fireEvent.pointerMove(window, { clientX: 40, clientY: 40 })
      })
      expect(controlBar()).toBeInTheDocument()

      // …and then stops. This episode has never been played, and it still goes.
      act(() => {
        vi.advanceTimersByTime(1700)
      })
      expect(video.paused).toBe(true)
      expect(controlBar()).toBeNull()
      expect(surface).toHaveClass('cursor-none')

      act(() => {
        fireEvent.pointerMove(window, { clientX: 80, clientY: 80 })
      })
      expect(controlBar()).toBeInTheDocument()
      expect(surface).not.toHaveClass('cursor-none')
    } finally {
      vi.useRealTimers()
    }
  })

  /**
   * Two things outrank the timer because both are the page saying something
   * playback cannot show, and both put a control inside the bar's own fade
   * group that has to stay reachable while they are up.
   */
  it('holds the bar open while the end overlay is showing', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO_NEXT_READY } })

    const video = await readyVideo()
    expect(controlBar()).toBeInTheDocument()

    vi.useFakeTimers()
    try {
      act(() => {
        fireEvent.ended(video)
      })
      act(() => {
        vi.advanceTimersByTime(10_000)
      })
      expect(screen.getByText('Next: Episode 2')).toBeInTheDocument()
      expect(controlBar()).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  /** A drag still pins it: the track may not go out from under the finger. */
  it('holds the bar open while the scrubber is being dragged', async () => {
    renderPlayer()

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)
    const track = screen.getByRole('slider', { name: 'Seek' })
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      width: 200,
    } as DOMRect)

    vi.useFakeTimers()
    try {
      act(() => {
        void video.play()
      })
      act(() => {
        fireEvent.pointerDown(track, { clientX: 50 })
      })
      act(() => {
        vi.advanceTimersByTime(10_000)
      })
      expect(controlBar()).toBeInTheDocument()

      // Let go, and the ordinary timer applies again.
      act(() => {
        fireEvent.pointerUp(track, { clientX: 50 })
      })
      act(() => {
        vi.advanceTimersByTime(1700)
      })
      expect(controlBar()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  /** A pointer resting on the bar is not asking for anything (owner, M15). */
  it('hides even while the pointer is sitting still over the bar', async () => {
    renderPlayer()

    const video = await readyVideo()

    vi.useFakeTimers()
    try {
      act(() => {
        void video.play()
      })
      act(() => {
        fireEvent.pointerMove(window, { clientX: 10, clientY: 10 })
      })
      // No further moves: the pointer is parked, wherever it is parked.
      act(() => {
        vi.advanceTimersByTime(2200)
      })
      expect(controlBar()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  /**
   * The control's two faces (owner, 2026-09-17): before, a tick and "Mark
   * watched"; after, a **cross** and "Mark unwatched" — the verb the press
   * would carry out, rather than a second statement of what the filled disc
   * already says.
   */
  it('marks the episode watched from the bar, and takes the mark off (FR-W3)', async () => {
    const unwatched: PlayInfo = { ...PLAY_INFO, episode: { ...PLAY_INFO.episode, watched: false } }
    const { fetchMock } = renderPlayer({
      [PLAY_PATH]: { body: unwatched },
      'POST /api/episodes/9001/watched': {
        body: { completed: true, newly_completed: false, list_progress: 1 },
      },
      'DELETE /api/episodes/9001/watched': {
        body: { completed: false, newly_completed: false, list_progress: 0 },
      },
    })

    const mark = await screen.findByRole('button', { name: 'Mark watched' })
    expect(mark).toHaveAttribute('aria-pressed', 'false')
    expect(mark).toHaveAttribute('title', 'Mark watched')
    // Unwatched: one tick, on an outlined disc.
    expect(mark.querySelectorAll('svg path')).toHaveLength(1)
    expect(mark.querySelector('circle')).toHaveClass('fill-none')
    await userEvent.click(mark)

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('POST /api/episodes/9001/watched')
    })
    const unmark = await screen.findByRole('button', { name: 'Mark unwatched' })
    expect(unmark).toHaveAttribute('aria-pressed', 'true')
    expect(unmark).toHaveAttribute('title', 'Mark unwatched')
    // Watched: the cross is two strokes, on a filled disc — the show page's
    // pressed-pill treatment, with the action as the glyph.
    expect(unmark.querySelectorAll('svg path')).toHaveLength(2)
    expect(unmark.querySelector('circle')).toHaveClass('fill-current')

    await userEvent.click(unmark)
    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('DELETE /api/episodes/9001/watched')
    })
    const again = await screen.findByRole('button', { name: 'Mark watched' })
    expect(again).toHaveAttribute('aria-pressed', 'false')
    expect(again.querySelectorAll('svg path')).toHaveLength(1)
  })

  it('offers no undo for an episode under the latest watched one (FR-W5)', async () => {
    // The tick is filled because the viewer has watched it, and this is not
    // the episode the un-mark would move: it lowers the list by one from the
    // top (FR-S4, revised 2026-09-13), so there is nothing here to press.
    const byList: PlayInfo = {
      ...PLAY_INFO,
      episode: { ...PLAY_INFO.episode, watched: true, watched_source: 'progress' },
    }
    const { fetchMock } = renderPlayer({
      [PLAY_PATH]: { body: byList },
      'DELETE /api/episodes/9001/watched': {
        body: { completed: false, newly_completed: false, list_progress: 1 },
      },
    })

    const pill = await screen.findByRole('button', { name: 'Watched' })
    expect(pill).toHaveAttribute('aria-pressed', 'true')
    expect(pill).toHaveAttribute('aria-disabled', 'true')
    expect(pill).toHaveAttribute('title', 'Unwatch from the latest watched episode down')
    expect(screen.queryByRole('button', { name: 'Mark unwatched' })).not.toBeInTheDocument()

    await userEvent.click(pill)

    expect(requestsMade(fetchMock)).not.toContain('DELETE /api/episodes/9001/watched')
    // The glyph stays filled: the viewer has watched it either way. And it
    // stays a *tick* — the cross names an action, and this pill has none
    // (owner, 2026-09-17).
    expect(pill.querySelector('circle')).toHaveClass('fill-current')
    expect(pill.querySelectorAll('svg path')).toHaveLength(1)
  })

  /**
   * The ⟲10 / ⟳10 pair had its arc on the wrong side (owner, 2026-09-17): the
   * back control has to read as a rewind — the ring open on the left, the head
   * turning counter-clockwise into that opening — and the forward one as the
   * same drawing mirrored, rather than as a second path that can drift.
   */
  it('draws the back skip as a rewind and the forward one as its mirror', async () => {
    renderPlayer()

    await readyVideo(false)
    const back = screen.getByRole('button', { name: 'Back 10 seconds' })
    const forward = screen.getByRole('button', { name: 'Forward 10 seconds' })

    const paths = (button: HTMLElement): string[] =>
      Array.from(button.querySelectorAll('svg g path')).map((path) => path.getAttribute('d') ?? '')

    // One drawing: the forward glyph is the rewind flipped about the vertical.
    expect(paths(back)).toEqual(paths(forward))
    expect(back.querySelector('svg g')?.getAttribute('transform')).toBeNull()
    expect(forward.querySelector('svg g')?.getAttribute('transform')).toBe(
      'translate(24 0) scale(-1 1)',
    )

    // `M<x> <y> A<rx> <ry> 0 1 1 <x2> <y2>`: both ends of the ring are left of
    // centre, so the quarter it is missing — the opening — is on the left.
    const ring = numbersIn(paths(back)[0] ?? '')
    const [ringX, ringY] = [ring[0] ?? NaN, ring[1] ?? NaN]
    expect(ringX).toBeLessThan(12)
    expect(ring[7]).toBeLessThan(12)

    // `M<x> <y> H<x2> V<y2>`: the head's corner is the ring's upper end, its
    // arms trailing right and up — an arrow pointing down into the opening,
    // which is anticlockwise, which is backwards.
    const head = numbersIn(paths(back)[1] ?? '')
    const [armX, armY, cornerX, topY] = [
      head[0] ?? NaN,
      head[1] ?? NaN,
      head[2] ?? NaN,
      head[3] ?? NaN,
    ]
    expect(cornerX).toBe(ringX)
    expect(armY).toBe(ringY)
    expect(armX).toBeGreaterThan(cornerX)
    expect(topY).toBeLessThan(armY)

    // The number reads through the middle of both, upright: it sits outside
    // the mirrored group, so "10" never comes out backwards.
    expect(back.querySelector('svg text')?.textContent).toBe('10')
    expect(forward.querySelector('svg text')?.textContent).toBe('10')
    expect(forward.querySelector('svg text')?.closest('g')).toBeNull()
  })

  /**
   * The words came off the bar; none of them came off the page. Every glyph
   * still says what it is to a screen reader and to a hover.
   */
  it('says in words what each glyph means', async () => {
    renderPlayer()

    await readyVideo()

    expect(screen.getByRole('button', { name: 'Play or pause' })).toBeInTheDocument()
    const fullscreen = screen.getByRole('button', { name: 'Fullscreen' })
    expect(fullscreen).toHaveAttribute('title', 'Fullscreen')
    expect(fullscreen).toHaveAttribute('aria-pressed', 'false')

    // This fixture's episode is already watched, so the mark is pressed and
    // the control offers the undo by name.
    const watched = screen.getByRole('button', { name: 'Mark unwatched' })
    expect(watched).toHaveAttribute('aria-pressed', 'true')
    expect(watched).toHaveAttribute('title', 'Mark unwatched')

    // The two neighbours, and nothing else, still live in the Episodes nav.
    const nav = screen.getByRole('navigation', { name: 'Episodes' })
    expect(within(nav).getAllByRole('button')).toHaveLength(2)
    expect(within(nav).getByRole('button', { name: 'Previous episode' })).toBeInTheDocument()
    expect(within(nav).getByRole('button', { name: 'Next episode 2' })).toBeInTheDocument()

    // The two skip buttons are glyphs now too, and say so.
    const back = screen.getByRole('button', { name: 'Back 10 seconds' })
    expect(back).toHaveAttribute('title', 'Back 10 seconds')
    const forward = screen.getByRole('button', { name: 'Forward 10 seconds' })
    expect(forward).toHaveAttribute('title', 'Forward 10 seconds')
  })

  /**
   * The chrome's shape, not just its contents (M22 mock): the transport in
   * the middle of the picture, flanked by the episode arrows; and a bottom
   * block of the scrubber over a row of pills — what to do about this
   * episode on the left, how to watch it on the right, fullscreen last.
   * Asserted in document order, because the order is the point.
   */
  it('lays the controls out as the mock draws them, in order', async () => {
    renderPlayer()

    const video = await readyVideo()
    fireEvent.loadedMetadata(video)
    video.currentTime = 0
    fireEvent.timeUpdate(video)

    const names = (root: Element): string[] =>
      Array.from(root.querySelectorAll('button, a')).map(
        (node) => node.getAttribute('aria-label') ?? node.textContent ?? '',
      )

    // The transport, then the Episodes nav laid over its ends.
    const transport = screen.getByTestId('player-transport')
    expect(names(transport)).toEqual([
      'Back 10 seconds',
      'Play or pause',
      'Forward 10 seconds',
      'Previous episode',
      'Next episode 2',
    ])
    const nav = screen.getByRole('navigation', { name: 'Episodes' })
    expect(transport).toContainElement(nav)
    expect(within(nav).getAllByRole('button')).toHaveLength(2)

    // The bottom block: the scrubber, then the pills.
    const bar = screen.getByRole('group', { name: 'Player controls' })
    expect(bar.children[0]).toContainElement(screen.getByRole('slider', { name: 'Seek' }))
    const pills = screen.getByTestId('player-pills')
    expect(Array.from(pills.children).map(names)).toEqual([
      ['Skip 1:25', 'Mark unwatched'],
      ['Speed 1×', 'Fullscreen'],
    ])
  })

  it('says what the episode is, beside the show it belongs to', async () => {
    renderPlayer()

    expect(
      await screen.findByRole('heading', { name: FRIEREN.title.preferred }),
    ).toBeInTheDocument()
    // M22: the line under the title is the episode; what the file is moved
    // to the rendition chip and the audio chip.
    expect(screen.getByText(/The Journey’s End$/)).toHaveTextContent(
      'Episode 1 · The Journey’s End',
    )
    expect(screen.getByTestId('rendition-chip')).toHaveTextContent(
      '1080p · English subtitles in the picture',
    )
    expect(screen.getByTestId('audio-chip')).toHaveTextContent('Audio · Japanese')
  })
})

/**
 * Autoplay (owner, 2026-09-17). Opening an episode is the decision, so the page
 * plays it — but the browser has the last word, and the whole of this is about
 * losing that argument gracefully: muted rather than silent-and-stopped, and a
 * play button rather than an error, with the attempt never repeated.
 */
describe('Player autoplay', () => {
  const UNMUTE = 'Tap to unmute'

  it('starts playing once the source is attached, from the resumed position', async () => {
    renderPlayer()

    const video = await readyVideo()
    expect(video.paused).toBe(true)

    await loadMetadata(video)

    expect(video.paused).toBe(false)
    expect(video.muted).toBe(false)
    // After the seek, not before it: the episode must not start at zero and
    // then jump to where the viewer was.
    expect(video.currentTime).toBe(PLAY_INFO.resume_position)
    expect(playAttempts()).toBe(1)
    expect(screen.queryByText(UNMUTE)).not.toBeInTheDocument()
  })

  it('retries muted when sound is refused, and offers the sound back', async () => {
    renderPlayer()

    const video = await readyVideo(true, 'muted-only')
    await loadMetadata(video)

    // Playing, silently, after exactly two attempts — audible, then muted.
    await waitFor(() => {
      expect(video.paused).toBe(false)
    })
    expect(video.muted).toBe(true)
    expect(playAttempts()).toBe(2)

    const pill = await screen.findByRole('button', { name: UNMUTE })
    // Quiet: it is a pill over the bar, not an alert.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    await userEvent.click(pill)
    expect(video.muted).toBe(false)
    // And it keeps playing: unmuting is not a restart.
    expect(video.paused).toBe(false)
    expect(screen.queryByText(UNMUTE)).not.toBeInTheDocument()
    expect(playAttempts()).toBe(2)
  })

  it('takes the pill away when the viewer unmutes from the keyboard instead', async () => {
    renderPlayer()

    const video = await readyVideo(true, 'muted-only')
    await loadMetadata(video)
    await screen.findByRole('button', { name: UNMUTE })

    // `m` is the shortcut the pill is only a second way to reach (FR-S6).
    fireEvent.keyDown(window, { key: 'm' })
    fireEvent.volumeChange(video)

    await waitFor(() => {
      expect(screen.queryByText(UNMUTE)).not.toBeInTheDocument()
    })
    expect(video.muted).toBe(false)
  })

  it('falls back to the play button when even muted playback is refused', async () => {
    renderPlayer()

    const video = await readyVideo(true, 'blocked')
    await loadMetadata(video)

    // Two attempts and then it stops: a policy does not change its mind
    // because it was asked a third time.
    await waitFor(() => {
      expect(playAttempts()).toBe(2)
    })
    expect(video.paused).toBe(true)
    // The mute is undone, so the viewer's first press has sound.
    expect(video.muted).toBe(false)
    expect(screen.queryByText(UNMUTE)).not.toBeInTheDocument()
    // No error: nothing went wrong, and the bar's play button is the answer.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Play or pause' }))
    expect(playAttempts()).toBe(3)
  })
})

/**
 * The picture itself is a control (M15 sign-off): click to play or pause,
 * double-click for fullscreen. The whole difficulty is that a double click is
 * two clicks, so the single one has to be held back long enough to find out
 * whether it was the first half of one — otherwise going fullscreen would also
 * stop the episode, at exactly the moment nobody wants it stopped.
 */
describe('Player video gestures', () => {
  function controlBar(): HTMLElement | null {
    return screen.queryByRole('group', { name: 'Player controls' })
  }

  it('plays on a single click of the video, once the double-click window passes', async () => {
    stubFullscreen()
    renderPlayer()

    const video = await readyVideo()

    vi.useFakeTimers()
    try {
      act(() => {
        fireEvent.click(video)
      })
      // Nothing yet: the click is still waiting to be contradicted.
      expect(video.paused).toBe(true)

      act(() => {
        vi.advanceTimersByTime(300)
      })
      expect(video.paused).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('goes fullscreen on a double click, and does not pause as well', async () => {
    const { request } = stubFullscreen()
    renderPlayer()

    const video = await readyVideo()

    vi.useFakeTimers()
    try {
      act(() => {
        fireEvent.click(video)
      })
      act(() => {
        vi.advanceTimersByTime(120)
      })
      act(() => {
        fireEvent.click(video)
      })
      expect(request).toHaveBeenCalledTimes(1)

      // The pending single click was cancelled, so playback never moved.
      act(() => {
        vi.advanceTimersByTime(600)
      })
      expect(video.paused).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('toggles fullscreen from the bar and renames the button when it lands', async () => {
    const { request, exit } = stubFullscreen()
    renderPlayer()

    await readyVideo()

    await userEvent.click(screen.getByRole('button', { name: 'Fullscreen' }))
    expect(request).toHaveBeenCalledTimes(1)

    // The browser owns the state; the page reads it back off the document.
    act(() => {
      enterFullscreen()
    })
    const leave = await screen.findByRole('button', { name: 'Exit fullscreen' })
    expect(leave).toHaveAttribute('aria-pressed', 'true')

    await userEvent.click(leave)
    expect(exit).toHaveBeenCalledTimes(1)
  })

  it('pauses on a single mouse click of a playing video, once the window passes', async () => {
    stubFullscreen()
    renderPlayer()

    const video = await readyVideo()

    vi.useFakeTimers()
    try {
      act(() => {
        void video.play()
      })
      act(() => {
        fireEvent.pointerDown(window, { pointerType: 'mouse' })
        fireEvent.click(video)
      })
      expect(video.paused).toBe(false)

      act(() => {
        vi.advanceTimersByTime(300)
      })
      expect(video.paused).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  /** Hide the bar the way the page does: an idle pointer while it plays. */
  function playUntilHidden(video: HTMLVideoElement): void {
    act(() => {
      void video.play()
    })
    act(() => {
      vi.advanceTimersByTime(2200)
    })
    expect(controlBar()).toBeNull()
  }

  /** One finger press and release on the picture, as the iPad delivers it. */
  function tap(video: HTMLVideoElement): void {
    act(() => {
      fireEvent.pointerDown(window, { pointerType: 'touch' })
      fireEvent.touchStart(window)
      fireEvent.click(video)
    })
  }

  /**
   * On touch a tap is about the controls and only the controls (owner,
   * 2026-10-18, after the real-iPad check): play and pause are the bar's
   * centre button. This replaces the old "the second tap pauses" behaviour.
   */
  it('lets a touch tap bring the hidden controls back without pausing', async () => {
    renderPlayer()

    const video = await readyVideo()

    vi.useFakeTimers()
    try {
      playUntilHidden(video)

      tap(video)
      expect(controlBar()).toBeInTheDocument()
      act(() => {
        vi.advanceTimersByTime(400)
      })
      expect(controlBar()).toBeInTheDocument()
      expect(video.paused).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('hides the shown controls on a touch tap, and never pauses (touch no longer pauses)', async () => {
    renderPlayer()

    const video = await readyVideo()

    vi.useFakeTimers()
    try {
      playUntilHidden(video)
      tap(video)
      act(() => {
        vi.advanceTimersByTime(400)
      })
      expect(controlBar()).toBeInTheDocument()

      // The bar is up: this tap takes it away, after the double-tap wait.
      tap(video)
      expect(controlBar()).toBeInTheDocument()
      act(() => {
        vi.advanceTimersByTime(300)
      })
      expect(controlBar()).toBeNull()
      expect(video.paused).toBe(false)

      // And a paused video stays paused: a tap does not play either.
      act(() => {
        video.pause()
      })
      expect(controlBar()).toBeInTheDocument()
      tap(video)
      act(() => {
        vi.advanceTimersByTime(300)
      })
      expect(controlBar()).toBeNull()
      expect(video.paused).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads the chrome at press time from a bare touchstart too', async () => {
    renderPlayer()

    const video = await readyVideo()

    vi.useFakeTimers()
    try {
      playUntilHidden(video)
      act(() => {
        fireEvent.touchStart(window)
        fireEvent.click(video)
      })
      act(() => {
        vi.advanceTimersByTime(300)
      })
      expect(controlBar()).toBeInTheDocument()

      act(() => {
        vi.advanceTimersByTime(100)
        fireEvent.touchStart(window)
        fireEvent.click(video)
      })
      act(() => {
        vi.advanceTimersByTime(300)
      })
      expect(controlBar()).toBeNull()
      expect(video.paused).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('goes fullscreen on a touch double-tap, without pausing or hiding the bar', async () => {
    const { request } = stubFullscreen()
    renderPlayer()

    const video = await readyVideo()

    vi.useFakeTimers()
    try {
      act(() => {
        void video.play()
      })
      expect(controlBar()).toBeInTheDocument()

      tap(video)
      act(() => {
        vi.advanceTimersByTime(120)
      })
      tap(video)
      expect(request).toHaveBeenCalledTimes(1)

      act(() => {
        vi.advanceTimersByTime(600)
      })
      expect(video.paused).toBe(false)
      // The first tap's pending hide was cancelled with it.
      expect(controlBar()).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })
})

/**
 * A progress write that does not land is invisible by design — nothing about
 * the video changes — so the only thing that tells a viewer their place is
 * being lost is this strip. One miss is not worth saying anything about; a run
 * of them is.
 */
describe('Player progress reporting failures', () => {
  const FAILING_PROGRESS = { status: 500, body: { detail: 'boom' } }

  /**
   * One forced report. `pause` bypasses the reporter's minimum gap, so each
   * call is exactly one write — and no `loadedmetadata` is fired, which keeps
   * the resume toast (and its own Dismiss) out of the way.
   */
  function reportAt(video: HTMLVideoElement, position: number): void {
    video.currentTime = position
    fireEvent.timeUpdate(video)
    fireEvent.pause(video)
  }

  async function progressWrites(
    fetchMock: ReturnType<typeof mockApi>,
    count: number,
  ): Promise<void> {
    await waitFor(() => {
      expect(requestsMade(fetchMock).filter((path) => path === PROGRESS_PATH)).toHaveLength(count)
    })
  }

  function banner(): HTMLElement {
    const strip = screen.getByText(PROGRESS_UNSAVED).closest('[role="status"]')
    if (strip === null) throw new Error('the warning is not in a status region')
    return strip as HTMLElement
  }

  /** A run of failed writes, one at a time: each is a separate mutation. */
  async function failWrites(
    video: HTMLVideoElement,
    fetchMock: ReturnType<typeof mockApi>,
    positions: number[],
  ): Promise<void> {
    let sent = requestsMade(fetchMock).filter((path) => path === PROGRESS_PATH).length
    for (const position of positions) {
      reportAt(video, position)
      await progressWrites(fetchMock, ++sent)
    }
  }

  function failingPlayer() {
    return renderPlayer({
      [PLAY_PATH]: { body: PLAY_INFO },
      'POST /api/progress': FAILING_PROGRESS,
    })
  }

  it('says nothing until three writes in a row have failed', async () => {
    const { fetchMock } = failingPlayer()
    const video = await readyVideo()

    await failWrites(video, fetchMock, [100])
    expect(screen.queryByText(PROGRESS_UNSAVED)).not.toBeInTheDocument()

    await failWrites(video, fetchMock, [200])
    expect(screen.queryByText(PROGRESS_UNSAVED)).not.toBeInTheDocument()

    await failWrites(video, fetchMock, [300])
    expect(await screen.findByText(PROGRESS_UNSAVED)).toBeInTheDocument()
    // Non-blocking: the video is still there and still playable.
    expect(document.querySelector('video')).toBeInTheDocument()
  })

  it('takes the warning back down as soon as a write lands', async () => {
    const { fetchMock } = failingPlayer()
    const video = await readyVideo()

    await failWrites(video, fetchMock, [100, 200, 300])
    await screen.findByText(PROGRESS_UNSAVED)

    // The connection comes back; the next report is the proof.
    mockApi({
      'GET /api/auth/me': { body: TEST_USER },
      [PLAY_PATH]: { body: PLAY_INFO },
      'POST /api/progress': { body: PROGRESS_RESULT },
    })
    reportAt(video, 400)

    await waitFor(() => {
      expect(screen.queryByText(PROGRESS_UNSAVED)).not.toBeInTheDocument()
    })
  })

  /**
   * The strip carries the only Dismiss there is, and it sits inside the chrome
   * that the idle timer fades. While the warning is up the bar stays, whatever
   * the pointer is doing (owner, 2026-09-12).
   */
  it('holds the control bar open while the warning is up', async () => {
    const { fetchMock } = failingPlayer()
    const video = await readyVideo()

    await failWrites(video, fetchMock, [100, 200, 300])
    await screen.findByText(PROGRESS_UNSAVED)

    vi.useFakeTimers()
    try {
      act(() => {
        vi.advanceTimersByTime(10_000)
      })
      expect(screen.getByRole('group', { name: 'Player controls' })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the bar up on a touch tap while the warning holds it', async () => {
    const { fetchMock } = failingPlayer()
    const video = await readyVideo()

    await failWrites(video, fetchMock, [100, 200, 300])
    await screen.findByText(PROGRESS_UNSAVED)

    vi.useFakeTimers()
    try {
      act(() => {
        void video.play()
      })
      act(() => {
        fireEvent.pointerDown(window, { pointerType: 'touch' })
        fireEvent.touchStart(window)
        fireEvent.click(video)
      })
      act(() => {
        vi.advanceTimersByTime(400)
      })
      expect(screen.getByRole('group', { name: 'Player controls' })).toBeInTheDocument()
      expect(video.paused).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets the viewer wave the warning away', async () => {
    const { fetchMock } = failingPlayer()
    const video = await readyVideo()

    await failWrites(video, fetchMock, [100, 200, 300])
    await screen.findByText(PROGRESS_UNSAVED)

    await userEvent.click(within(banner()).getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByText(PROGRESS_UNSAVED)).not.toBeInTheDocument()

    // A fourth failure does not bring back something already waved away.
    await failWrites(video, fetchMock, [500])
    expect(screen.queryByText(PROGRESS_UNSAVED)).not.toBeInTheDocument()
  })
})

/**
 * The subtitle track at play time (FR-S10, M20 T3): a remuxed rendition's
 * WebVTT track is on by default, the CC button switches it off and on, and the
 * choice is remembered on this device for this account.
 */
describe('Player subtitles (FR-S10)', () => {
  const WITH_SUBTITLES: PlayInfo = { ...PLAY_INFO, subtitles: { lang: 'en' } }
  const SUBTITLES_KEY = `arc:subtitles-off:${String(TEST_USER.id)}`

  beforeEach(() => {
    window.localStorage.clear()
  })

  afterEach(() => {
    window.localStorage.clear()
  })

  /** What hls.js does with the master's `DEFAULT=YES` subtitle group. */
  function offerTrack(hls: FakeHls): void {
    act(() => {
      hls.subtitleTracks = [{ default: true }]
      hls.emit(Events.SUBTITLE_TRACKS_UPDATED, {})
    })
  }

  it('shows the CC button with the track showing on load', async () => {
    renderPlayer({ [PLAY_PATH]: { body: WITH_SUBTITLES } })

    const video = await readyVideo()
    const hls = instances[0]
    if (hls === undefined) throw new Error('no hls.js instance')
    offerTrack(hls)
    await loadMetadata(video)

    const button = await screen.findByRole('button', { name: 'Subtitles' })
    expect(button).toHaveAttribute('aria-pressed', 'true')
    expect(hls.subtitleTrack).toBe(0)
    // Selected but `hidden`: Arc draws the cues above the bar (FR-S11).
    expect(hls.subtitleDisplay).toBe(false)
  })

  it('toggles the track off and remembers it across a remount', async () => {
    const user = userEvent.setup()
    const { fetchMock, view } = renderPlayer({ [PLAY_PATH]: { body: WITH_SUBTITLES } })

    const video = await readyVideo()
    const first = instances[0]
    if (first === undefined) throw new Error('no hls.js instance')
    offerTrack(first)
    await loadMetadata(video)
    // `/me` has answered, so the choice is filed under this account.
    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('GET /api/auth/me')
    })

    await user.click(await screen.findByRole('button', { name: 'Subtitles' }))

    expect(screen.getByRole('button', { name: 'Subtitles' })).toHaveAttribute(
      'aria-pressed',
      'false',
    )
    expect(first.subtitleTrack).toBe(-1)
    expect(first.subtitleDisplay).toBe(false)
    expect(window.localStorage.getItem(SUBTITLES_KEY)).toBe('1')

    view.unmount()
    resetHls()
    renderPlayer({ [PLAY_PATH]: { body: WITH_SUBTITLES } })
    const again = await readyVideo()
    const second = instances[0]
    if (second === undefined) throw new Error('no hls.js instance')
    // hls.js auto-selects the DEFAULT=YES track; the remembered choice undoes it.
    act(() => {
      second.subtitleTracks = [{ default: true }]
      second.subtitleTrack = 0
      second.emit(Events.SUBTITLE_TRACK_SWITCH, { id: 0 })
    })
    await loadMetadata(again)

    const button = await screen.findByRole('button', { name: 'Subtitles' })
    await waitFor(() => {
      expect(button).toHaveAttribute('aria-pressed', 'false')
    })
    expect(second.subtitleTrack).toBe(-1)

    // And back on, which forgets the "off".
    await user.click(button)
    expect(second.subtitleTrack).toBe(0)
    expect(window.localStorage.getItem(SUBTITLES_KEY)).toBeNull()
  })

  it('draws the subtitles inside the player, and not once they are off (FR-S11)', async () => {
    const user = userEvent.setup()
    renderPlayer({ [PLAY_PATH]: { body: WITH_SUBTITLES } })
    const video = await readyVideo()
    const hls = instances[0]
    if (hls === undefined) throw new Error('no hls.js instance')
    offerTrack(hls)
    await loadMetadata(video)

    // Inside the element fullscreen is asked of, so fullscreen keeps it.
    const player = video.closest('.fixed')
    expect(player?.querySelector('[data-testid="subtitle-overlay"]')).not.toBeNull()
    // Arc draws them: the picture itself is never moved for a text track.
    expect(video.style.transform).toBe('')

    await user.click(await screen.findByRole('button', { name: 'Subtitles' }))
    expect(document.querySelector('[data-testid="subtitle-overlay"]')).toBeNull()
  })

  it('treats a burn-in transcode as burned in, and a remux without a track as not (FR-S11)', async () => {
    const burned: PlayInfo = {
      ...PLAY_INFO,
      subtitles: null,
      episode: {
        ...PLAY_INFO.episode,
        rendition: { ...READY_RENDITION, subtitle_lang: 'en', kind: 'transcode' },
      },
    }
    const view = renderPlayer({ [PLAY_PATH]: { body: burned } })
    const video = await readyVideo()
    await loadMetadata(video)
    expect(video.style.transform).toBe('translateY(0px) scale(1)')
    expect(document.querySelector('[data-testid="subtitle-overlay"]')).toBeNull()
    view.view.unmount()

    resetHls()
    const plain: PlayInfo = {
      ...PLAY_INFO,
      subtitles: null,
      episode: {
        ...PLAY_INFO.episode,
        rendition: { ...READY_RENDITION, subtitle_lang: null, kind: 'remux' },
      },
    }
    renderPlayer({ [PLAY_PATH]: { body: plain } })
    const again = await readyVideo()
    expect(again.style.transform).toBe('')
  })

  it('offers no CC button for a rendition with no text track', async () => {
    renderPlayer({ [PLAY_PATH]: { body: { ...PLAY_INFO, subtitles: null } } })

    const video = await readyVideo()
    await loadMetadata(video)

    expect(await screen.findByRole('button', { name: 'Fullscreen' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Subtitles' })).not.toBeInTheDocument()
  })

  it('still plays with subtitles on when storage is blocked', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError')
    })
    try {
      renderPlayer({ [PLAY_PATH]: { body: WITH_SUBTITLES } })
      await readyVideo()
      expect(await screen.findByRole('button', { name: 'Subtitles' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
    } finally {
      getItem.mockRestore()
    }
  })

  it('reads the stored choice once per account, not on every render', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem')
    try {
      const { fetchMock } = renderPlayer({ [PLAY_PATH]: { body: WITH_SUBTITLES } })
      const video = await readyVideo()
      await waitFor(() => {
        expect(requestsMade(fetchMock)).toContain('GET /api/auth/me')
      })
      await loadMetadata(video)
      for (const position of [800, 801, 802, 803, 804]) seekTo(video, position)

      const reads = getItem.mock.calls.filter(([key]) => key === SUBTITLES_KEY)
      expect(reads).toHaveLength(1)
    } finally {
      getItem.mockRestore()
    }
  })

  it('starts hls.js at the resume position, not the live edge', async () => {
    renderPlayer({ [PLAY_PATH]: { body: WITH_SUBTITLES } })

    await readyVideo(false)
    expect(instances[0]?.config.startPosition).toBe(PLAY_INFO.resume_position)
  })

  it('starts hls.js at 0 when there is nothing to resume', async () => {
    renderPlayer({ [PLAY_PATH]: { body: PLAY_INFO_LAST } })

    await readyVideo(false)
    expect(instances[0]?.config.startPosition).toBe(0)
  })
})

/**
 * The duration a live stream is measured against (FR-S4, M20 plan C8): the
 * media element's grows with the download, so the server's is reported.
 */
describe('Player duration while live (FR-S4)', () => {
  const LIVE: PlayInfo = {
    ...PLAY_INFO,
    resume_position: null,
    duration: 1440,
    live: {
      front_seconds: 300,
      expected_duration: 1440,
      download_progress: 0.2,
      seeders: 12,
      ended: false,
    },
  }

  it('reports the server duration, never the media element’s', async () => {
    const { fetchMock } = renderPlayer({ [PLAY_PATH]: { body: LIVE } })

    const video = await readyVideo(false)
    // Five minutes downloaded: the element says 300 s.
    equipVideo(video, 300)
    await loadMetadata(video)
    seekTo(video, 290)
    fireEvent.pause(video)

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('POST /api/progress')
    })
    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')
    expect(posts.length).toBeGreaterThan(0)
    for (const [, init] of posts) {
      expect(jsonBodyOf(init).duration_s).toBe(1440)
    }
  })
})

/**
 * The real-iPad finding (owner, 2026-10-18): an installed home-screen web app
 * refuses element fullscreen and the button did nothing. The request is now
 * made robustly — standard, then Safari's prefixed one — and a refusal is
 * said, pointing at Safari, rather than swallowed.
 */
describe('Player fullscreen request', () => {
  const REFUSED = "Fullscreen isn't available in this window. Open Arc in Safari for fullscreen."

  async function flush(): Promise<void> {
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  function pressFullscreen(): void {
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Fullscreen' }))
    })
  }

  it('uses the standard request when the browser offers it', async () => {
    const { request } = stubFullscreen()
    const prefixed = stubPrefixedFullscreen().request
    renderPlayer()
    await readyVideo()

    pressFullscreen()
    await flush()

    expect(request).toHaveBeenCalledTimes(1)
    expect(prefixed).not.toHaveBeenCalled()
  })

  it("falls back to Safari's prefixed request when the standard one is missing", async () => {
    const { request } = stubPrefixedFullscreen()
    renderPlayer()
    await readyVideo()

    pressFullscreen()
    await flush()

    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.instances[0]).toBeInstanceOf(HTMLElement)
  })

  it('falls back to the prefixed request when the standard one rejects', async () => {
    const { request } = stubFullscreen(true)
    const prefixed = stubPrefixedFullscreen().request
    renderPlayer()
    await readyVideo()

    pressFullscreen()
    await flush()

    expect(request).toHaveBeenCalledTimes(1)
    expect(prefixed).toHaveBeenCalledTimes(1)
  })

  it('says so when the request is rejected', async () => {
    stubFullscreen(true)
    renderPlayer()
    await readyVideo()

    pressFullscreen()

    const toast = await screen.findByText(REFUSED)
    expect(toast).toHaveAttribute('role', 'status')

    // It is dismissable.
    await userEvent.click(toast)
    expect(screen.queryByText(REFUSED)).toBeNull()
  })

  it('says so when a request resolves but nothing goes fullscreen', async () => {
    stubFullscreen()
    renderPlayer()
    await readyVideo()

    vi.useFakeTimers()
    try {
      pressFullscreen()
      await flush()
      // Inside the grace nothing is said yet.
      act(() => {
        vi.advanceTimersByTime(400)
      })
      expect(screen.queryByText(REFUSED)).toBeNull()

      act(() => {
        vi.advanceTimersByTime(200)
      })
      expect(screen.getByText(REFUSED)).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('says nothing when fullscreen succeeds, nor on leaving it', async () => {
    const { exit } = stubFullscreen()
    renderPlayer()
    await readyVideo()

    vi.useFakeTimers()
    try {
      pressFullscreen()
      await flush()
      act(() => {
        enterFullscreen()
      })
      act(() => {
        vi.advanceTimersByTime(2000)
      })
      expect(screen.queryByText(REFUSED)).toBeNull()

      act(() => {
        fireEvent.click(screen.getByRole('button', { name: 'Exit fullscreen' }))
      })
      expect(exit).toHaveBeenCalledTimes(1)
      act(() => {
        Reflect.deleteProperty(document, 'fullscreenElement')
        fireEvent(document, new Event('fullscreenchange'))
      })
      act(() => {
        vi.advanceTimersByTime(2000)
      })
      expect(screen.getByRole('button', { name: 'Fullscreen' })).toBeInTheDocument()
      expect(screen.queryByText(REFUSED)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads the prefixed state and event back into the button', async () => {
    stubPrefixedFullscreen()
    renderPlayer()
    await readyVideo()

    act(() => {
      setPrefixedFullscreenElement(document.body)
    })
    const leave = await screen.findByRole('button', { name: 'Exit fullscreen' })
    expect(leave).toHaveAttribute('aria-pressed', 'true')

    act(() => {
      setPrefixedFullscreenElement(null)
    })
    expect(await screen.findByRole('button', { name: 'Fullscreen' })).toHaveAttribute(
      'aria-pressed',
      'false',
    )
  })

  it('leaves through the prefixed exit when only that exists', async () => {
    const { exit } = stubPrefixedFullscreen()
    renderPlayer()
    await readyVideo()

    act(() => {
      setPrefixedFullscreenElement(document.body)
    })
    await userEvent.click(await screen.findByRole('button', { name: 'Exit fullscreen' }))

    expect(exit).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(REFUSED)).toBeNull()
  })

  it('goes through the same request from the f key', async () => {
    const { request } = stubFullscreen()
    renderPlayer()
    await readyVideo()

    await userEvent.keyboard('f')

    expect(request).toHaveBeenCalledTimes(1)
  })
})
