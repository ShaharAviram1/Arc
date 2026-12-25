import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KEEP_UNREACHABLE, OfflineButton, OfflineReason } from '@/components/OfflineButton'
import { ApiError } from '@/lib/api'
import type { EpisodeOut, OfflineCopyOut } from '@/lib/anime'
import type { KeepOut } from '@/lib/playback'
import { setDownloads } from '@/offline/downloads'
import { TEST_USER } from '@/test/apiMock'
import {
  downloadedRecord,
  managerHarness,
  recordEntry,
  smallCopy,
  type ManagerHarness,
} from '@/test/downloadFixtures'

const EPISODE: Pick<EpisodeOut, 'id' | 'number' | 'state' | 'download_url'> & {
  aired?: boolean
} = {
  id: 9001,
  number: 1,
  state: 'ready',
  download_url: '/media/9001/episode.mp4',
}
const FILE = 'episode-9001.mp4'

/** A browser that can: OPFS and a Worker constructor (jsdom has neither). */
function pretendOpfs() {
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory: () => Promise.reject(new Error('not in tests')) },
  })
  vi.stubGlobal('Worker', class {})
}

async function install(
  options: Parameters<typeof managerHarness>[0] = {},
): Promise<ManagerHarness> {
  const harness = managerHarness(options)
  harness.manager.setOwner(TEST_USER.id)
  await harness.manager.hydrate()
  setDownloads(harness.manager)
  return harness
}

function renderButton(props: Partial<Parameters<typeof OfflineButton>[0]> = {}) {
  return render(
    <MemoryRouter>
      <OfflineButton episode={EPISODE} {...props} />
      <OfflineReason episodeId={EPISODE.id} />
    </MemoryRouter>,
  )
}

/** The determinate ring's value, read off its progressbar. */
function ringValue(): string | null {
  return screen
    .getByRole('progressbar', { name: 'Download of episode 1' })
    .getAttribute('aria-valuenow')
}

function liveText(): string {
  return document.querySelector('[aria-live="polite"]')?.textContent ?? ''
}

beforeEach(() => {
  pretendOpfs()
})

afterEach(() => {
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'storage')
  setDownloads(null)
})

describe('OfflineButton (FR-S9, owner 2026-10-05)', () => {
  it('offers to keep the episode, and a tap starts the download', async () => {
    const { worker } = await install()
    const user = userEvent.setup()
    renderButton()

    const button = screen.getByRole('button', { name: 'Keep episode 1 offline' })
    expect(button).toHaveAttribute('title', 'Download into Arc to watch without a connection')
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    await user.click(button)

    expect(
      await screen.findByRole('button', { name: 'Downloading episode 1, 0% — pause' }),
    ).toBeInTheDocument()
    expect(worker.lastCommand()).toMatchObject({ cmd: 'download', url: '/media/9001/episode.mp4' })
  })

  it('draws the progress as a ring and says the percentage in its name', async () => {
    const { manager, worker } = await install()
    renderButton()
    await act(async () => {
      await manager.start({ episodeId: 9001, url: '/media/9001/episode.mp4' })
    })

    act(() => {
      worker.emit({ type: 'progress', name: FILE, offset: 84, total: 200, etag: null })
    })
    expect(
      screen.getByRole('button', { name: 'Downloading episode 1, 42% — pause' }),
    ).toBeInTheDocument()
    expect(ringValue()).toBe('42')
    const announced = liveText()
    expect(announced).toBe('Downloading episode 1.')

    // The live region speaks per state, not per percent.
    act(() => {
      worker.emit({ type: 'progress', name: FILE, offset: 120, total: 200, etag: null })
    })
    expect(ringValue()).toBe('60')
    expect(liveText()).toBe(announced)
  })

  it('pauses on a tap while downloading, shows why, and resumes on the next', async () => {
    const { manager, worker } = await install()
    await manager.start({ episodeId: 9001, url: '/media/9001/episode.mp4' })
    worker.emit({ type: 'progress', name: FILE, offset: 50, total: 200, etag: null })
    const user = userEvent.setup()
    renderButton()

    await user.click(screen.getByRole('button', { name: 'Downloading episode 1, 25% — pause' }))
    const paused = screen.getByRole('button', {
      name: 'Download of episode 1 paused at 25% — resume',
    })
    expect(paused).toHaveAttribute('title', 'Paused.')
    expect(ringValue()).toBe('25')
    // The reason, as a line, where the caller has room for one.
    expect(screen.getByText('Paused.')).toBeInTheDocument()

    await user.click(paused)
    expect(manager.record(9001)?.state).toMatch(/queued|downloading/)
  })

  it('reads as queued while another download runs, and a tap takes it out of the queue', async () => {
    const { manager } = await install()
    await manager.start({ episodeId: 9002, url: '/media/9002/episode.mp4' })
    await manager.start({ episodeId: 9001, url: '/media/9001/episode.mp4' })
    const user = userEvent.setup()
    renderButton()

    const queued = screen.getByRole('button', { name: 'Episode 1 is queued to download — pause' })
    expect(queued).toHaveAttribute('data-state', 'queued')
    await user.click(queued)
    expect(manager.record(9001)?.state).toBe('paused')
  })

  it('marks a failed download, says why, and a tap tries again', async () => {
    const { manager, worker } = await install()
    await manager.start({ episodeId: 9001, url: '/media/9001/episode.mp4' })
    worker.emit({ type: 'failed', name: FILE, offset: 9, code: 'error', reason: 'x' })
    const user = userEvent.setup()
    renderButton()

    const failed = screen.getByRole('button', { name: 'Download of episode 1 stopped — try again' })
    expect(screen.getByRole('alert')).toHaveTextContent(/stopped/)
    await user.click(failed)
    expect(manager.record(9001)?.state).toMatch(/queued|downloading/)
  })

  it('says so when the download could not even start, and a tap tries again', async () => {
    await install()
    const user = userEvent.setup()
    // No payload for this episode in the harness, so `start` rejects.
    render(
      <MemoryRouter>
        <OfflineButton
          episode={{ ...EPISODE, id: 4242, download_url: '/media/4242/episode.mp4' }}
        />
      </MemoryRouter>,
    )

    await user.click(screen.getByRole('button', { name: 'Keep episode 1 offline' }))
    expect(
      await screen.findByRole('button', {
        name: 'Could not start keeping episode 1 offline — try again',
      }),
    ).toBeInTheDocument()
  })

  describe('preparing on the server (M19)', () => {
    function preparing(progress: number | null): OfflineCopyOut {
      return { state: 'preparing', progress, size: null, url: null, codecs: 'avc1.640028' }
    }

    async function installPreparing(progress: number | null = null) {
      const harness = await install({
        requestCopy: () => Promise.resolve(preparing(null)),
        pollCopy: () => Promise.resolve(preparing(progress)),
      })
      await act(async () => {
        await harness.manager.start({ episodeId: 9001, url: '/media/9001/episode.mp4' })
      })
      return harness
    }

    it('says the server is preparing it, with no percent until the server gives one', async () => {
      await installPreparing()
      renderButton()

      const button = screen.getByRole('button', {
        name: 'Episode 1 is being prepared on the server — cancel',
      })
      expect(button).toHaveAttribute('data-state', 'preparing')
      expect(button.getAttribute('title')).toMatch(/smaller copy/)
      const ring = screen.getByRole('progressbar', { name: 'Preparing episode 1 on the server' })
      expect(ring).not.toHaveAttribute('aria-valuenow')
      expect(liveText()).toBe('Episode 1 is being prepared on the server.')
    })

    it("shows the server's percent once it has one", async () => {
      const { manager } = await installPreparing(0.4)
      renderButton()

      await act(async () => {
        manager.nudge()
        await Promise.resolve()
      })

      expect(
        await screen.findByRole('button', {
          name: 'Episode 1 is being prepared on the server, 40% — cancel',
        }),
      ).toBeInTheDocument()
      expect(
        screen.getByRole('progressbar', { name: 'Preparing episode 1 on the server' }),
      ).toHaveAttribute('aria-valuenow', '40')
    })

    it('stops waiting on a tap: the wish goes and Keep offline is back', async () => {
      const { manager, worker } = await installPreparing()
      const user = userEvent.setup()
      renderButton()

      await user.click(
        screen.getByRole('button', { name: 'Episode 1 is being prepared on the server — cancel' }),
      )

      await waitFor(() => {
        expect(manager.record(9001)).toBeUndefined()
      })
      expect(screen.getByRole('button', { name: 'Keep episode 1 offline' })).toBeInTheDocument()
      expect(worker.commands).toEqual([])
    })

    it('reads "Preparing" on the wide player pill', async () => {
      await installPreparing()
      renderButton({ variant: 'player' })

      const button = screen.getByRole('button', {
        name: 'Episode 1 is being prepared on the server — cancel',
      })
      expect(button).toHaveTextContent('Preparing')
    })
  })

  it('says which copy is on the device: the smaller one', async () => {
    const harness = managerHarness({
      initial: [
        recordEntry({
          ...downloadedRecord(TEST_USER.id, undefined, 210 * 1024 * 1024),
          name: 'episode-9001-o.mp4',
          url: smallCopy(9001).url,
          variant: 'small',
        }),
      ],
    })
    harness.files.set('episode-9001-o.mp4', 210 * 1024 * 1024)
    harness.manager.setOwner(TEST_USER.id)
    await harness.manager.hydrate()
    setDownloads(harness.manager)
    const user = userEvent.setup()
    renderButton()

    await user.click(screen.getByRole('button', { name: 'Episode 1 is on this device' }))

    expect(screen.getByRole('group', { name: 'Episode 1 on this device' })).toHaveTextContent(
      'Smaller copy for this device · 210 MB',
    )
  })

  describe('on this device', () => {
    async function installDownloaded(): Promise<ManagerHarness> {
      const harness = managerHarness({
        initial: [recordEntry(downloadedRecord(TEST_USER.id, undefined, 1000))],
      })
      harness.files.set(FILE, 1000)
      harness.manager.setOwner(TEST_USER.id)
      await harness.manager.hydrate()
      setDownloads(harness.manager)
      return harness
    }

    it('opens a menu in the page with the size, Remove and Downloads', async () => {
      await installDownloaded()
      const user = userEvent.setup()
      renderButton()

      const button = screen.getByRole('button', { name: 'Episode 1 is on this device' })
      expect(button).toHaveAttribute('aria-expanded', 'false')
      await user.click(button)

      expect(button).toHaveAttribute('aria-expanded', 'true')
      const menu = screen.getByRole('group', { name: 'Episode 1 on this device' })
      // Which copy it is (M19): a record from before the small copy is the full file.
      expect(menu).toHaveTextContent('Full-size copy · 1000 B')
      expect(within(menu).getByRole('link', { name: 'Go to Downloads' })).toHaveAttribute(
        'href',
        '/downloads',
      )
      expect(within(menu).getByRole('button', { name: 'Remove from this device' })).toBeEnabled()
    })

    it('removes the copy from the device, and offers to keep it again', async () => {
      const { manager, removed } = await installDownloaded()
      const confirmSpy = vi.spyOn(window, 'confirm')
      const user = userEvent.setup()
      renderButton()

      await user.click(screen.getByRole('button', { name: 'Episode 1 is on this device' }))
      await user.click(screen.getByRole('button', { name: 'Remove from this device' }))

      await waitFor(() => {
        expect(manager.record(9001)).toBeUndefined()
      })
      expect(removed).toEqual([FILE])
      expect(confirmSpy).not.toHaveBeenCalled()
      expect(
        await screen.findByRole('button', { name: 'Keep episode 1 offline' }),
      ).toBeInTheDocument()
    })

    it('will not remove the copy the player is playing, and says why', async () => {
      const { manager } = await installDownloaded()
      const user = userEvent.setup()
      renderButton({ variant: 'player', playingFromDevice: true })

      await user.click(screen.getByRole('button', { name: 'Episode 1 is on this device' }))
      const remove = screen.getByRole('button', { name: 'Remove from this device' })
      expect(remove).toBeDisabled()
      expect(remove).toHaveAccessibleDescription(
        'Playing from this copy. Remove it after you leave the player.',
      )
      expect(manager.record(9001)?.state).toBe('downloaded')
    })

    it('puts the menu away on Escape and on a tap elsewhere, and tells the caller', async () => {
      await installDownloaded()
      const onMenuOpenChange = vi.fn()
      const user = userEvent.setup()
      renderButton({ onMenuOpenChange })

      const button = screen.getByRole('button', { name: 'Episode 1 is on this device' })
      await user.click(button)
      expect(onMenuOpenChange).toHaveBeenLastCalledWith(true)
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('group')).not.toBeInTheDocument()
      expect(onMenuOpenChange).toHaveBeenLastCalledWith(false)

      await user.click(button)
      fireEvent.pointerDown(document.body)
      expect(screen.queryByRole('group')).not.toBeInTheDocument()
    })
  })

  describe('renders nothing', () => {
    it('for an un-aired episode that is not ready', async () => {
      await install()
      renderButton({
        episode: { ...EPISODE, state: 'not_wanted', download_url: null, aired: false },
      })
      expect(screen.queryByRole('button')).not.toBeInTheDocument()
    })

    it('for a not-ready episode whose payload does not say it aired', async () => {
      await install()
      renderButton({ episode: { ...EPISODE, state: 'preparing' } })
      expect(screen.queryByRole('button')).not.toBeInTheDocument()
    })

    it('for an aired episode the row may not keep (a trip on another device)', async () => {
      await install()
      renderButton({
        episode: { ...EPISODE, state: 'downloading', download_url: null, aired: true },
        keepable: false,
      })
      expect(screen.queryByRole('button')).not.toBeInTheDocument()
    })

    it('for an episode with no file route', async () => {
      await install()
      renderButton({ episode: { ...EPISODE, download_url: null } })
      expect(screen.queryByRole('button')).not.toBeInTheDocument()
    })

    it('on a browser with no OPFS or no workers', async () => {
      await install()
      Reflect.deleteProperty(navigator, 'storage')
      renderButton()
      expect(screen.queryByRole('button')).not.toBeInTheDocument()
    })
  })
})

describe('keeping an episode the server lacks (FR-A17, M22)', () => {
  const NOT_READY = { ...EPISODE, state: 'searching', download_url: null, aired: true }

  function fetchingOut(patch: Partial<KeepOut> = {}): KeepOut {
    return {
      state: 'fetching',
      episode_state: 'searching',
      progress: null,
      seeders: null,
      ...patch,
    }
  }

  it('a tap keeps it once, says Arc is fetching it, and a second tap stops waiting', async () => {
    const postKeep = vi.fn(() => Promise.resolve(fetchingOut()))
    const deleteKeep = vi.fn(() => Promise.resolve(null))
    const getKeep = vi.fn(() => Promise.resolve(fetchingOut()))
    const { manager } = await install({ postKeep, deleteKeep, getKeep })
    const user = userEvent.setup()
    renderButton({ episode: NOT_READY })

    const button = screen.getByRole('button', { name: 'Keep episode 1 offline' })
    expect(button.getAttribute('title')).toContain('Arc fetches it on the server first')
    await user.click(button)

    const waiting = await screen.findByRole('button', {
      name: 'Arc is fetching episode 1 on the server — stop waiting',
    })
    expect(waiting).toHaveAttribute('data-state', 'fetching')
    expect(waiting.getAttribute('title')).toContain('searching for a release')
    expect(postKeep).toHaveBeenCalledTimes(1)
    expect(
      screen.getByText('Arc is fetching it on the server: searching for a release.'),
    ).toBeInTheDocument()
    expect(liveText()).toBe('Arc is fetching episode 1 on the server.')

    await user.click(waiting)
    await screen.findByRole('button', { name: 'Keep episode 1 offline' })
    expect(deleteKeep).toHaveBeenCalledTimes(1)
    expect(manager.record(9001)).toBeUndefined()
    expect(postKeep).toHaveBeenCalledTimes(1)
  })

  it('draws the server’s download percentage on the ring', async () => {
    const postKeep = vi.fn(() =>
      Promise.resolve(fetchingOut({ episode_state: 'downloading', progress: 0.43, seeders: 9 })),
    )
    await install({ postKeep })
    const user = userEvent.setup()
    renderButton({ episode: NOT_READY })
    await user.click(screen.getByRole('button', { name: 'Keep episode 1 offline' }))

    expect(
      await screen.findByRole('button', {
        name: 'Arc is fetching episode 1 on the server, 43% — stop waiting',
      }),
    ).toBeInTheDocument()
    expect(
      screen
        .getByRole('progressbar', { name: 'Arc fetching episode 1 on the server' })
        .getAttribute('aria-valuenow'),
    ).toBe('43')
    expect(
      screen.getByText('Arc is fetching it on the server: downloading · 43% · 9 seeders.'),
    ).toBeInTheDocument()
  })

  it.each([
    ['acquisition_paused', 'Arc is not fetching new episodes right now.'],
    ['storage_held', 'Arc is short of disk space.'],
    ['not_aired', 'This episode has not aired yet.'],
  ])('says the server’s sentence for %s and keeps nothing', async (code, message) => {
    const postKeep = vi.fn(() => Promise.reject(new ApiError(409, { detail: { code, message } })))
    const { manager } = await install({ postKeep })
    const user = userEvent.setup()
    renderButton({ episode: NOT_READY })
    await user.click(screen.getByRole('button', { name: 'Keep episode 1 offline' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(manager.record(9001)).toBeUndefined()
    expect(screen.getByRole('button', { name: 'Keep episode 1 offline' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('lists the open keeps, each linked, at the cap', async () => {
    const open = [
      { episode_id: 41, anime_id: 7, title: 'Mushishi', number: 3 },
      { episode_id: 52, anime_id: 8, title: 'Dungeon Meshi', number: 1 },
    ]
    const postKeep = vi.fn(() =>
      Promise.reject(
        new ApiError(409, { detail: { code: 'keep_cap', message: 'You already have 2…', open } }),
      ),
    )
    await install({ postKeep })
    const user = userEvent.setup()
    renderButton({ episode: NOT_READY })
    await user.click(screen.getByRole('button', { name: 'Keep episode 1 offline' }))

    const alert = await screen.findByRole('alert')
    const list = within(alert).getByRole('list', { name: 'Episodes Arc is fetching for you' })
    expect(within(list).getByRole('link', { name: 'Mushishi' })).toHaveAttribute('href', '/anime/7')
    expect(within(list).getAllByRole('link', { name: 'Episode 3' })[0]).toHaveAttribute(
      'href',
      '/watch/41',
    )
    expect(within(list).getByRole('link', { name: 'Dungeon Meshi' })).toHaveAttribute(
      'href',
      '/anime/8',
    )
  })

  it('says a press that found no connection kept nothing', async () => {
    const postKeep = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')))
    const { manager } = await install({ postKeep })
    const user = userEvent.setup()
    renderButton({ episode: NOT_READY })
    await user.click(screen.getByRole('button', { name: 'Keep episode 1 offline' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(KEEP_UNREACHABLE)
    expect(manager.record(9001)).toBeUndefined()
  })

  it('a keep that ended on the server is pressed again only by a tap', async () => {
    const postKeep = vi.fn(() => Promise.resolve(fetchingOut()))
    const getKeep = vi.fn(() => Promise.reject(new ApiError(404, null)))
    const { manager } = await install({ postKeep, getKeep })
    await manager.keep({ episodeId: 9001 })
    await act(async () => {
      manager.nudge()
      await Promise.resolve()
    })
    const user = userEvent.setup()
    renderButton({ episode: NOT_READY })

    const stopped = await screen.findByRole('button', {
      name: 'Download of episode 1 stopped — try again',
    })
    expect(screen.getByText(/no longer fetching this episode/)).toBeInTheDocument()
    expect(postKeep).toHaveBeenCalledTimes(1)
    await user.click(stopped)
    await waitFor(() => {
      expect(postKeep).toHaveBeenCalledTimes(2)
    })
  })

  it('leaves a ready episode on the old path: no keep is pressed', async () => {
    const postKeep = vi.fn(() => Promise.resolve(fetchingOut()))
    await install({ postKeep })
    const user = userEvent.setup()
    renderButton({ episode: { ...EPISODE, aired: true } })
    await user.click(screen.getByRole('button', { name: 'Keep episode 1 offline' }))
    await screen.findByRole('button', { name: /^Downloading episode 1/ })
    expect(postKeep).not.toHaveBeenCalled()
  })
})
