import { QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { routes, routeTransitionFor, withRouteTransitions } from '@/app/router'
import { MotionProvider } from '@/components/ui/motion'
import { LARGE_MEDIA_QUERY, PHONE_MEDIA_QUERY } from '@/lib/media'
import { createQueryClient } from '@/lib/queryClient'
import { setDownloads, type DownloadRecord, type Downloads } from '@/offline/downloads'
import { mockApi, requestsMade, TEST_ADMIN, TEST_USER, type MockResponse } from '@/test/apiMock'
import { downloadsInFlight } from '@/offline/useDownloads'
import { downloadedRecord, managerHarness } from '@/test/downloadFixtures'
import { setMediaQuery, setReducedMotion } from '@/test/matchMedia'
import { flushMotion } from '@/test/motionFrames'

const HEALTH = { body: { status: 'ok', version: '0.1.0', env: 'test' } }
const REVIEW_SUMMARY = 'GET /api/review/summary'
const ACQUISITION_STATUS = 'GET /api/acquisition/status'
const PAUSED_NOTE = 'Acquisition paused'
/** The other brake, named for its cause because it lifts itself (FR-T6). */
const HELD_NOTE = 'Acquisition held (disk)'
/** The mark is a link home; the image inside it is decorative. */
const LOGO_LABEL = 'Arc — Home'
const DOWNLOADS_LABEL = 'Downloads on this device'

/** The bar's brake chip, found by the phrase a screen reader hears. */
async function brakeChip(label: string) {
  const chip = (await screen.findByText(label)).closest('[role="status"]')
  expect(chip).not.toBeNull()
  return chip as HTMLElement
}

/** An acquisition status body with the flags set however we say. */
function status(paused: boolean, held = false) {
  return {
    body: { paused, storage_held: held, active_wants: 4, searching: 1, downloading: 0 },
  }
}

/** OPFS and a Worker: what `canDownloadInApp` asks for (jsdom has neither). */
function pretendOpfs() {
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory: () => Promise.reject(new Error('not in tests')) },
  })
  vi.stubGlobal('Worker', class {})
}

interface RenderOptions {
  me?: typeof TEST_USER
  review?: MockResponse
  acquisition?: MockResponse
  path?: string
  /** A phone width (below 768px; the 390px layout). */
  phone?: boolean
  /** From 1024px (the default on a wide screen); `false` for 768–1023px, the iPad in portrait. */
  large?: boolean
  /** Sees the router before the transition wrapper does (to spy on what it is asked). */
  beforeWrap?: (router: ReturnType<typeof createMemoryRouter>) => void
}

/** The signed-in app, with whatever the shell's own queries should answer. */
function renderShell({
  me = TEST_USER,
  review,
  acquisition,
  path = '/',
  phone = false,
  large = true,
  beforeWrap,
}: RenderOptions = {}) {
  setMediaQuery(PHONE_MEDIA_QUERY, phone)
  setMediaQuery(LARGE_MEDIA_QUERY, !phone && large)
  const fetchMock = mockApi({
    'GET /api/auth/me': { body: me },
    'GET /api/health': HEALTH,
    // Home reads the viewer's list to build its hero; answered here so a
    // shell test is not waiting out a retry on a 404 it does not care about.
    'GET /api/list': { body: [] },
    [REVIEW_SUMMARY]: review ?? { body: { pending: 0 } },
    ...(acquisition ? { [ACQUISITION_STATUS]: acquisition } : {}),
  })
  const base = createMemoryRouter(routes, { initialEntries: [path] })
  beforeWrap?.(base)
  const router = withRouteTransitions(base)
  render(
    <QueryClientProvider client={createQueryClient()}>
      <MotionProvider>
        <RouterProvider router={router} />
      </MotionProvider>
    </QueryClientProvider>,
  )
  return { fetchMock, router }
}

/** The avatar, once the session has resolved. */
function avatar() {
  return screen.findByRole('button', { name: 'Account' })
}

/** The open account sheet. */
function sheet() {
  return screen.getByRole('dialog', { name: 'Account' })
}

async function openAccountMenu() {
  const user = userEvent.setup()
  await user.click(await avatar())
  await flushMotion()
  return user
}

afterEach(() => {
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'storage')
})

describe('Top bar', () => {
  it('shows the mark and the three places, with the current one marked', async () => {
    renderShell()

    expect(await screen.findByRole('link', { name: LOGO_LABEL })).toBeInTheDocument()
    const nav = screen.getByRole('navigation', { name: 'Main' })
    expect(
      within(nav)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(['Home', 'Schedule', 'My list'])
    expect(within(nav).getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page')
    expect(within(nav).getByRole('link', { name: 'Schedule' })).not.toHaveAttribute('aria-current')
    expect(within(nav).getByRole('link', { name: 'My list' })).not.toHaveAttribute('aria-current')
  })

  it('makes the mark the way back Home', async () => {
    const { router } = renderShell({ path: '/schedule' })

    const logo = await screen.findByRole('link', { name: LOGO_LABEL })
    expect(logo).toHaveAttribute('href', '/')
    // The image is decorative: the link is named once, not twice.
    const image = logo.querySelector('img')
    expect(image).toHaveAttribute('src', '/arc-logo.png')
    expect(image).toHaveAttribute('alt', '')
    expect(screen.queryByRole('img', { name: 'Arc' })).not.toBeInTheDocument()

    await userEvent.click(logo)
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/')
    })
  })

  it('moves the current-page mark with the route', async () => {
    const { router } = renderShell({ path: '/schedule' })

    const nav = await screen.findByRole('navigation', { name: 'Main' })
    expect(within(nav).getByRole('link', { name: 'Schedule' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(within(nav).getByRole('link', { name: 'Home' })).not.toHaveAttribute('aria-current')

    await userEvent.click(within(nav).getByRole('link', { name: 'My list' }))
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/list')
    })
    expect(within(nav).getByRole('link', { name: 'My list' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(within(nav).getByRole('link', { name: 'Schedule' })).not.toHaveAttribute('aria-current')
  })

  it('marks no place on a page that is not one of them', async () => {
    renderShell({ path: '/mal' })

    const nav = await screen.findByRole('navigation', { name: 'Main' })
    for (const link of within(nav).getAllByRole('link')) {
      expect(link).not.toHaveAttribute('aria-current')
    }
    // Still one tab stop: the first item.
    expect(within(nav).getByRole('link', { name: 'Home' })).toHaveAttribute('tabindex', '0')
  })

  it('is one tab stop whose arrows move focus without navigating, and Enter follows', async () => {
    const { router } = renderShell()

    const nav = await screen.findByRole('navigation', { name: 'Main' })
    const home = within(nav).getByRole('link', { name: 'Home' })
    const schedule = within(nav).getByRole('link', { name: 'Schedule' })
    const list = within(nav).getByRole('link', { name: 'My list' })
    expect(home).toHaveAttribute('tabindex', '0')
    expect(schedule).toHaveAttribute('tabindex', '-1')
    expect(list).toHaveAttribute('tabindex', '-1')

    const user = userEvent.setup()
    home.focus()
    await user.keyboard('{ArrowRight}')
    expect(schedule).toHaveFocus()
    await user.keyboard('{End}')
    expect(list).toHaveFocus()
    await user.keyboard('{ArrowRight}')
    expect(home).toHaveFocus()
    await user.keyboard('{ArrowLeft}')
    expect(list).toHaveFocus()
    await user.keyboard('{Home}')
    expect(home).toHaveFocus()
    // An arrow never navigates on its own.
    expect(router.state.location.pathname).toBe('/')

    await user.keyboard('{ArrowRight}{Enter}')
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/schedule')
    })
  })

  it('keeps Recommendations out of the nav, in the account sheet', async () => {
    renderShell()

    const nav = await screen.findByRole('navigation', { name: 'Main' })
    expect(within(nav).queryByRole('link', { name: 'Recommendations' })).not.toBeInTheDocument()
    await openAccountMenu()
    expect(within(sheet()).getByRole('link', { name: 'Recommendations' })).toHaveAttribute(
      'href',
      '/recs',
    )
  })

  it('sends a typed query to Search after the pause, as one navigation', async () => {
    const { router } = renderShell()

    const user = userEvent.setup()
    await user.type(await screen.findByRole('searchbox', { name: 'Search' }), 'frieren')

    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/search')
    })
    expect(router.state.location.search).toBe('?q=frieren')
  })

  it('waits out the debounce before it navigates', async () => {
    const { router } = renderShell()
    const field = await screen.findByRole('searchbox', { name: 'Search' })

    vi.useFakeTimers()
    try {
      fireEvent.change(field, { target: { value: 'spi' } })
      act(() => {
        vi.advanceTimersByTime(200)
      })
      fireEvent.change(field, { target: { value: 'spice' } })
      act(() => {
        vi.advanceTimersByTime(299)
      })
      // Neither prefix has gone anywhere: each keystroke restarted the wait.
      expect(router.state.location.pathname).toBe('/')
      await act(async () => {
        vi.advanceTimersByTime(1)
        await Promise.resolve()
      })
    } finally {
      vi.useRealTimers()
    }
    await waitFor(() => {
      expect(router.state.location.search).toBe('?q=spice')
    })
    expect(router.state.location.pathname).toBe('/search')
  })

  it('fills the field from the URL when Search is arrived at directly', async () => {
    renderShell({ path: '/search?q=spice' })

    expect(await screen.findByRole('searchbox', { name: 'Search' })).toHaveValue('spice')
  })
})

describe('Downloads icon', () => {
  function records(...states: DownloadRecord['state'][]): Downloads {
    const out: Record<number, DownloadRecord> = {}
    states.forEach((state, index) => {
      const record = downloadedRecord(TEST_USER.id)
      out[9000 + index] = { ...record, episodeId: 9000 + index, state }
    })
    return out
  }

  it('counts the copies still on their way, not the finished, paused or failed ones', () => {
    expect(downloadsInFlight({})).toBe(0)
    expect(
      downloadsInFlight(
        records('downloading', 'queued', 'preparing', 'downloaded', 'paused', 'failed'),
      ),
    ).toBe(3)
  })

  it('links to Downloads with no badge while nothing is downloading', async () => {
    pretendOpfs()
    renderShell()

    const link = await screen.findByRole('link', { name: DOWNLOADS_LABEL })
    expect(link).toHaveAttribute('href', '/downloads')
    expect(link.querySelector('[data-badge]')).toBeNull()
  })

  it('wears a badge with the count, and says it, while episodes are downloading', async () => {
    pretendOpfs()
    const harness = managerHarness()
    vi.spyOn(harness.manager, 'getSnapshot').mockReturnValue(
      records('downloading', 'preparing', 'downloaded'),
    )
    setDownloads(harness.manager)
    renderShell()

    const link = await screen.findByRole('link', {
      name: `${DOWNLOADS_LABEL}, 2 in progress`,
    })
    expect(link.querySelector('[data-badge]')).toHaveTextContent('2')
    expect(link.querySelector('[data-badge]')).toHaveAttribute('aria-hidden', 'true')
  })

  it('is absent where the browser cannot keep files', async () => {
    renderShell()

    await screen.findByRole('navigation', { name: 'Main' })
    expect(screen.queryByRole('link', { name: /Downloads on this device/ })).not.toBeInTheDocument()
  })
})

describe('Account sheet', () => {
  it('stays shut until the avatar is used', async () => {
    renderShell()

    const button = await avatar()
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(button).toHaveAttribute('aria-haspopup', 'dialog')
    expect(screen.queryByRole('dialog', { name: 'Account' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Log out' })).not.toBeInTheDocument()
  })

  it('opens as a dialog holding everything that is not a daily place', async () => {
    renderShell()
    await openAccountMenu()

    expect(await avatar()).toHaveAttribute('aria-expanded', 'true')
    const panel = sheet()
    expect(
      within(panel)
        .getAllByRole('link')
        .map((link) => [link.textContent, link.getAttribute('href')]),
    ).toEqual([
      ['MyAnimeList', '/mal'],
      ['Recommendations', '/recs'],
      ['Review', '/review'],
      ['Account', '/account'],
    ])
    expect(within(panel).getByText(TEST_USER.email)).toBeInTheDocument()
    expect(within(panel).getByRole('button', { name: 'Log out' })).toBeInTheDocument()
  })

  it('wears the account initial', async () => {
    renderShell()

    expect(await avatar()).toHaveTextContent('V')
  })

  it('offers Admin to an admin and nobody else', async () => {
    renderShell({ me: TEST_ADMIN })
    await openAccountMenu()

    expect(within(sheet()).getByRole('link', { name: 'Admin' })).toHaveAttribute('href', '/admin')
  })

  it('does not offer Admin to a member', async () => {
    renderShell()
    await openAccountMenu()

    expect(within(sheet()).queryByRole('link', { name: 'Admin' })).not.toBeInTheDocument()
  })

  it('closes when a destination in it is chosen', async () => {
    const { router } = renderShell()
    const user = await openAccountMenu()

    await user.click(within(sheet()).getByRole('link', { name: 'MyAnimeList' }))
    await flushMotion()

    expect(router.state.location.pathname).toBe('/mal')
    expect(screen.queryByRole('dialog', { name: 'Account' })).not.toBeInTheDocument()
  })

  it('opens onto its first item and moves on the arrow keys', async () => {
    renderShell()
    const user = await openAccountMenu()

    expect(screen.getByRole('link', { name: 'MyAnimeList' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('link', { name: 'Recommendations' })).toHaveFocus()
    await user.keyboard('{ArrowUp}')
    expect(screen.getByRole('link', { name: 'MyAnimeList' })).toHaveFocus()
    // Wraps, rather than stopping dead at the top.
    await user.keyboard('{ArrowUp}')
    expect(screen.getByRole('button', { name: 'Log out' })).toHaveFocus()
    await user.keyboard('{Home}')
    expect(screen.getByRole('link', { name: 'MyAnimeList' })).toHaveFocus()
  })

  it('closes on Escape and hands focus back to the avatar', async () => {
    renderShell()
    const user = await openAccountMenu()

    await user.keyboard('{Escape}')
    await flushMotion()

    expect(screen.queryByRole('dialog', { name: 'Account' })).not.toBeInTheDocument()
    expect(await avatar()).toHaveFocus()
    expect(await avatar()).toHaveAttribute('aria-expanded', 'false')
  })

  it('closes on a click outside and hands focus back to the avatar', async () => {
    renderShell()
    const user = await openAccountMenu()

    await user.click(document.body)
    await flushMotion()

    expect(screen.queryByRole('dialog', { name: 'Account' })).not.toBeInTheDocument()
    const button = await avatar()
    await waitFor(() => {
      expect(button).toHaveFocus()
    })
  })

  it('stays open on a click inside it', async () => {
    renderShell()
    const user = await openAccountMenu()

    await user.click(within(sheet()).getByText(TEST_USER.email))
    await flushMotion()

    expect(sheet()).toBeInTheDocument()
  })

  it('logs out from the sheet', async () => {
    const { fetchMock } = renderShell()
    const user = await openAccountMenu()

    await user.click(within(sheet()).getByRole('button', { name: 'Log out' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('POST /api/auth/logout')
    })
  })

  it('opens and closes with no animation to wait for under reduced motion', async () => {
    setReducedMotion(true)
    renderShell()
    const user = userEvent.setup()

    await user.click(await avatar())
    // No flush: nothing is animating in.
    expect(sheet()).toBeInTheDocument()
    expect(sheet().style.opacity === '' || sheet().style.opacity === '1').toBe(true)

    await user.keyboard('{Escape}')
    await flushMotion()
    expect(screen.queryByRole('dialog', { name: 'Account' })).not.toBeInTheDocument()
  })
})

describe('Account sheet review badge', () => {
  it('shows a count pill on the Review entry when files are waiting', async () => {
    renderShell({ review: { body: { pending: 3 } } })
    await openAccountMenu()

    const pill = screen.getByLabelText('3 files need review')
    expect(pill).toHaveTextContent('3')
    // It hangs off the entry rather than floating somewhere on its own.
    expect(screen.getByRole('link', { name: /Review/ })).toContainElement(pill)
  })

  it('counts the season packs waiting for a pick with the files (M21)', async () => {
    renderShell({ review: { body: { pending: 2, packs: 1 } } })
    await openAccountMenu()

    expect(screen.getByLabelText('3 items need review')).toHaveTextContent('3')
  })

  it('says it in the singular for a single file', async () => {
    renderShell({ review: { body: { pending: 1 } } })
    await openAccountMenu()

    expect(screen.getByLabelText('1 file needs review')).toHaveTextContent('1')
  })

  it('shows no pill when nothing is waiting', async () => {
    const { fetchMock } = renderShell({ review: { body: { pending: 0 } } })
    await openAccountMenu()

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(REVIEW_SUMMARY)
    })
    expect(screen.queryByLabelText(/need(s)? review/)).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Review' })).toHaveTextContent(/^Review$/)
  })

  it('shows no pill when the count cannot be fetched', async () => {
    const { fetchMock } = renderShell({ review: { status: 500, body: { detail: 'boom' } } })
    await openAccountMenu()

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(REVIEW_SUMMARY)
    })
    expect(screen.queryByLabelText(/need(s)? review/)).not.toBeInTheDocument()
    // `retry: false`: a badge is not worth hammering a failing endpoint.
    expect(requestsMade(fetchMock).filter((call) => call === REVIEW_SUMMARY)).toHaveLength(1)
  })

  it('does not ask for the count while logged out', async () => {
    const fetchMock = mockApi({
      'GET /api/auth/me': { status: 401, body: { detail: 'not authenticated' } },
    })
    const router = createMemoryRouter(routes, { initialEntries: ['/'] })
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MotionProvider>
          <RouterProvider router={router} />
        </MotionProvider>
      </QueryClientProvider>,
    )

    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument()
    expect(requestsMade(fetchMock)).not.toContain(REVIEW_SUMMARY)
  })

  it('asks for the count once per mount, whether or not the sheet is opened', async () => {
    const { fetchMock } = renderShell({ review: { body: { pending: 2 } } })

    await avatar()
    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(REVIEW_SUMMARY)
    })
    expect(requestsMade(fetchMock).filter((call) => call === REVIEW_SUMMARY)).toHaveLength(1)
  })
})

describe('Acquisition brake', () => {
  it('shows an amber chip in the bar, announced, while acquisition is paused', async () => {
    renderShell({ me: TEST_ADMIN, acquisition: status(true) })

    const chip = await brakeChip(PAUSED_NOTE)
    expect(chip.closest('header')).not.toBeNull()
  })

  it('says it in the account sheet too, above Log out', async () => {
    renderShell({ me: TEST_ADMIN, acquisition: status(true) })
    await brakeChip(PAUSED_NOTE)
    await openAccountMenu()

    const note = within(sheet()).getByText(PAUSED_NOTE)
    expect(note.compareDocumentPosition(screen.getByRole('button', { name: 'Log out' }))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
  })

  it('says nothing while acquisition is running', async () => {
    const { fetchMock } = renderShell({ me: TEST_ADMIN, acquisition: status(false) })
    await openAccountMenu()

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(ACQUISITION_STATUS)
    })
    expect(screen.queryByText(PAUSED_NOTE)).not.toBeInTheDocument()
    expect(document.querySelector('[data-brake]')).toBeNull()
  })

  it('names the disk instead when the storage guard is what stopped it', async () => {
    renderShell({ me: TEST_ADMIN, acquisition: status(false, true) })

    expect(await brakeChip(HELD_NOTE)).toHaveAttribute('data-brake', 'held')
    expect(screen.queryByText(PAUSED_NOTE)).not.toBeInTheDocument()
  })

  it('says "paused" when both are true, because that is the one to undo', async () => {
    renderShell({ me: TEST_ADMIN, acquisition: status(true, true) })

    expect(await brakeChip(PAUSED_NOTE)).toHaveAttribute('data-brake', 'paused')
    expect(screen.queryByText(HELD_NOTE)).not.toBeInTheDocument()
  })

  it('does not ask a non-admin, and never shows them the chip', async () => {
    const { fetchMock } = renderShell({ acquisition: status(true) })
    await openAccountMenu()

    expect(requestsMade(fetchMock)).not.toContain(ACQUISITION_STATUS)
    expect(screen.queryByText(PAUSED_NOTE)).not.toBeInTheDocument()
  })

  it('says nothing when the status cannot be fetched', async () => {
    const { fetchMock } = renderShell({
      me: TEST_ADMIN,
      acquisition: { status: 500, body: { detail: 'boom' } },
    })
    await openAccountMenu()

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(ACQUISITION_STATUS)
    })
    expect(screen.queryByText(PAUSED_NOTE)).not.toBeInTheDocument()
    // `retry: false`: a status line is not worth hammering a failing endpoint.
    expect(requestsMade(fetchMock).filter((call) => call === ACQUISITION_STATUS)).toHaveLength(1)
  })

  it('keeps the chip on a phone, short on screen and whole for a screen reader', async () => {
    renderShell({ me: TEST_ADMIN, acquisition: status(true), phone: true })

    const chip = await brakeChip(PAUSED_NOTE)
    expect(within(chip).getByText('Paused')).toHaveAttribute('aria-hidden', 'true')
  })
})

describe('Phone chrome (390px)', () => {
  it('puts the places in a floating tab bar instead of the segmented nav', async () => {
    renderShell({ phone: true })

    const tabs = await screen.findByRole('navigation', { name: 'Main' })
    expect(
      within(tabs)
        .getAllByRole('link')
        .map((link) => [link.textContent, link.getAttribute('href')]),
    ).toEqual([
      ['Home', '/'],
      ['Schedule', '/schedule'],
      ['My list', '/list'],
      ['Search', '/search'],
    ])
    expect(within(tabs).getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page')
    // One nav, not two.
    expect(screen.getAllByRole('navigation')).toHaveLength(1)
  })

  it('offers Offline in place of Search where the browser can keep files', async () => {
    pretendOpfs()
    renderShell({ phone: true, path: '/downloads' })

    const tabs = await screen.findByRole('navigation', { name: 'Main' })
    expect(within(tabs).getByRole('link', { name: 'Offline' })).toHaveAttribute(
      'href',
      '/downloads',
    )
    expect(within(tabs).getByRole('link', { name: 'Offline' })).toHaveAttribute(
      'aria-current',
      'page',
    )
    expect(within(tabs).queryByRole('link', { name: 'Search' })).not.toBeInTheDocument()
  })

  it('moves along the tab bar on the arrow keys and follows a tab on Enter', async () => {
    const { router } = renderShell({ phone: true })

    const tabs = await screen.findByRole('navigation', { name: 'Main' })
    const home = within(tabs).getByRole('link', { name: 'Home' })
    expect(home).toHaveAttribute('tabindex', '0')

    const user = userEvent.setup()
    home.focus()
    await user.keyboard('{ArrowRight}')
    expect(within(tabs).getByRole('link', { name: 'Schedule' })).toHaveFocus()
    await user.keyboard('{ArrowLeft}{ArrowLeft}')
    expect(within(tabs).getByRole('link', { name: 'Search' })).toHaveFocus()
    expect(router.state.location.pathname).toBe('/')

    await user.keyboard('{Home}{ArrowRight}{Enter}')
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/schedule')
    })
    expect(within(tabs).getByRole('link', { name: 'Schedule' })).toHaveAttribute(
      'aria-current',
      'page',
    )
  })

  it('collapses the bar to the mark, a search button that expands, and the avatar', async () => {
    renderShell({ phone: true })

    const user = userEvent.setup()
    // The mark is the same way home on a phone.
    expect(await screen.findByRole('link', { name: LOGO_LABEL })).toHaveAttribute('href', '/')
    expect(await avatar()).toBeInTheDocument()
    expect(screen.queryByRole('searchbox', { name: 'Search' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Search' }))
    expect(screen.getByRole('searchbox', { name: 'Search' })).toHaveFocus()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('searchbox', { name: 'Search' })).not.toBeInTheDocument()
  })

  it('reaches Log out and every account place from the avatar at 390px', async () => {
    renderShell({ me: TEST_ADMIN, phone: true, review: { body: { pending: 2 } } })
    await openAccountMenu()

    const panel = sheet()
    expect(panel).toHaveAttribute('aria-modal', 'true')
    for (const name of ['MyAnimeList', 'Recommendations', 'Admin', 'Account']) {
      expect(within(panel).getByRole('link', { name })).toBeInTheDocument()
    }
    expect(within(panel).getByLabelText('2 files need review')).toBeInTheDocument()
    expect(within(panel).getByText(TEST_ADMIN.email)).toBeInTheDocument()
    expect(within(panel).getByRole('button', { name: 'Log out' })).toBeInTheDocument()
    // Rendered over the page, outside the bar that opened it.
    expect(panel.closest('header')).toBeNull()
  })

  it('keeps focus inside the sheet, and closes on Escape back to the avatar', async () => {
    renderShell({ phone: true })
    const user = await openAccountMenu()

    expect(screen.getByRole('link', { name: 'MyAnimeList' })).toHaveFocus()
    await user.tab({ shift: true })
    expect(within(sheet()).getByRole('button', { name: 'Close' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('link', { name: 'MyAnimeList' })).toHaveFocus()

    await user.keyboard('{Escape}')
    await flushMotion()
    expect(screen.queryByRole('dialog', { name: 'Account' })).not.toBeInTheDocument()
    expect(await avatar()).toHaveFocus()
  })

  it('closes on the scrim and on Close', async () => {
    renderShell({ phone: true })
    const user = await openAccountMenu()

    await user.click(screen.getByTestId('account-scrim'))
    await flushMotion()
    expect(screen.queryByRole('dialog', { name: 'Account' })).not.toBeInTheDocument()
    const button = await avatar()
    await waitFor(() => {
      expect(button).toHaveFocus()
    })

    await user.click(await avatar())
    await flushMotion()
    await user.click(within(sheet()).getByRole('button', { name: 'Close' }))
    await flushMotion()
    expect(screen.queryByRole('dialog', { name: 'Account' })).not.toBeInTheDocument()
  })

  it('does not render the phone chrome on a desktop width', async () => {
    renderShell({ phone: false })

    const nav = await screen.findByRole('navigation', { name: 'Main' })
    expect(screen.getAllByRole('navigation')).toHaveLength(1)
    expect(screen.getByRole('searchbox', { name: 'Search' })).toBeInTheDocument()
    expect(within(nav).queryByRole('link', { name: 'Search' })).not.toBeInTheDocument()
  })
})

describe('Route transitions', () => {
  it('are a plain navigation where the browser has no view transitions (jsdom)', async () => {
    expect(typeof document.startViewTransition).toBe('undefined')
    const calls: unknown[][] = []
    const { router } = renderShell({
      beforeWrap: (base) => {
        const inner = base.navigate.bind(base)
        base.navigate = ((...args: Parameters<typeof inner>) => {
          calls.push(args)
          return inner(...args)
        }) as typeof base.navigate
      },
    })

    const nav = await screen.findByRole('navigation', { name: 'Main' })
    await userEvent.click(within(nav).getByRole('link', { name: 'Schedule' }))

    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/schedule')
    })
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      expect(call[1]).toMatchObject({ viewTransition: false })
    }
  })

  describe('where the browser has them', () => {
    function stubViewTransitions() {
      Object.defineProperty(document, 'startViewTransition', {
        configurable: true,
        value: vi.fn(),
      })
    }
    afterEach(() => {
      Reflect.deleteProperty(document, 'startViewTransition')
    })

    /** A `startViewTransition` that runs the update at once, as Chrome's does eventually. */
    function liveViewTransitions() {
      const start = vi.fn((update: () => unknown) => {
        const done = Promise.resolve().then(update)
        const settled = done.then(() => undefined)
        return {
          finished: settled,
          ready: settled,
          updateCallbackDone: settled,
          skipTransition: () => undefined,
        }
      })
      Object.defineProperty(document, 'startViewTransition', { configurable: true, value: start })
      return start
    }

    /** Navigates and lets the router settle (a transition included). */
    async function go(router: ReturnType<typeof createMemoryRouter>, to: string | number) {
      await act(async () => {
        await (typeof to === 'number' ? router.navigate(to) : router.navigate(to))
      })
      await flushMotion()
    }

    it('start a transition on an ordinary push', async () => {
      const start = liveViewTransitions()
      const { router } = renderShell()
      await screen.findByRole('navigation', { name: 'Main' })

      await go(router, '/schedule')
      expect(router.state.location.pathname).toBe('/schedule')
      expect(start).toHaveBeenCalledTimes(1)
    })

    it('never start one on Back out of the player, even to a page that faded before', async () => {
      const start = liveViewTransitions()
      const { router } = renderShell()
      await screen.findByRole('navigation', { name: 'Main' })

      // Home → Schedule fades, which react-router remembers for Home…
      await go(router, '/schedule')
      await go(router, -1)
      expect(router.state.location.pathname).toBe('/')
      // …then Home → the player (no fade) and Back over the video.
      await go(router, '/watch/1')
      expect(router.state.location.pathname).toBe('/watch/1')
      start.mockClear()

      await go(router, -1)
      expect(router.state.location.pathname).toBe('/')
      expect(start).not.toHaveBeenCalled()
    })

    it('never start one on Forward into the player', async () => {
      const start = liveViewTransitions()
      const { router } = renderShell()
      await screen.findByRole('navigation', { name: 'Main' })

      await go(router, '/schedule')
      await go(router, '/watch/1')
      await go(router, -1)
      start.mockClear()

      await go(router, 1)
      expect(router.state.location.pathname).toBe('/watch/1')
      expect(start).not.toHaveBeenCalled()
    })

    it('never start one on a push into the player', async () => {
      const start = liveViewTransitions()
      const { router } = renderShell()
      await screen.findByRole('navigation', { name: 'Main' })

      await go(router, '/watch/1')
      expect(start).not.toHaveBeenCalled()
    })

    it('fade Back between ordinary pages', async () => {
      const start = liveViewTransitions()
      const { router } = renderShell()
      await screen.findByRole('navigation', { name: 'Main' })

      await go(router, '/schedule')
      start.mockClear()
      await go(router, -1)
      expect(router.state.location.pathname).toBe('/')
      expect(start).toHaveBeenCalledTimes(1)
    })

    it('cross-fade between pages', () => {
      stubViewTransitions()
      expect(routeTransitionFor('/', '/schedule')).toBe(true)
      expect(routeTransitionFor('/schedule', { pathname: '/anime/7' })).toBe(true)
    })

    it('leave the player out, both ways', () => {
      stubViewTransitions()
      expect(routeTransitionFor('/anime/7', '/watch/12')).toBe(false)
      expect(routeTransitionFor('/watch/12', '/anime/7')).toBe(false)
    })

    it('leave a change of query alone (a search being refined)', () => {
      stubViewTransitions()
      expect(routeTransitionFor('/search', '/search?q=fri')).toBe(false)
    })

    it('stay off under reduced motion', () => {
      stubViewTransitions()
      setReducedMotion(true)
      expect(routeTransitionFor('/', '/schedule')).toBe(false)
    })
  })
})

describe('Search below 1024px (the wide bar on an iPad)', () => {
  it('shows a search button instead of the pill, which opens the field over the bar', async () => {
    renderShell({ large: false, me: TEST_ADMIN, acquisition: status(true) })

    const button = await screen.findByRole('button', { name: 'Search' })
    expect(screen.queryByRole('searchbox', { name: 'Search' })).not.toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(button)
    expect(screen.getByRole('searchbox', { name: 'Search' })).toHaveFocus()
    expect(screen.queryByRole('navigation', { name: 'Main' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('searchbox', { name: 'Search' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Search' })).toHaveFocus()
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument()
  })

  it('closes the field on Escape and hands focus back to the button', async () => {
    renderShell({ large: false })
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'Search' }))
    await user.keyboard('{Escape}')

    expect(screen.queryByRole('searchbox', { name: 'Search' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Search' })).toHaveFocus()
  })

  it('still sends a typed query to Search', async () => {
    const { router } = renderShell({ large: false })
    const user = userEvent.setup()

    await user.click(await screen.findByRole('button', { name: 'Search' }))
    await user.type(screen.getByRole('searchbox', { name: 'Search' }), 'frieren')

    await waitFor(() => {
      expect(router.state.location.search).toBe('?q=frieren')
    })
  })

  it('shows the pill and no button from 1024px', async () => {
    renderShell({ large: true })

    expect(await screen.findByRole('searchbox', { name: 'Search' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Search' })).not.toBeInTheDocument()
  })

  it('goes back to the pill when the window widens past 1024px with the field open', async () => {
    renderShell({ large: false })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Search' }))

    act(() => {
      setMediaQuery(LARGE_MEDIA_QUERY, true)
    })

    expect(screen.getByRole('searchbox', { name: 'Search' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument()
  })
})

describe('Touch targets (44px; iPads get the wide bar)', () => {
  /** The classes that make an element at least 44px tall. */
  const TALL = /(^|\s)(min-)?h-(11|12)(\s|$)/

  it('makes every tappable thing in the wide bar and its sheet at least 44px tall', async () => {
    pretendOpfs()
    renderShell({ me: TEST_ADMIN })

    const nav = await screen.findByRole('navigation', { name: 'Main' })
    for (const link of within(nav).getAllByRole('link')) expect(link.className).toMatch(TALL)
    expect(screen.getByRole('link', { name: LOGO_LABEL }).className).toMatch(TALL)
    // `size-11` / `h-11 w-11` from the icon button's builder.
    expect(screen.getByRole('link', { name: DOWNLOADS_LABEL }).className).toMatch(/(h|size)-11/)
    expect(screen.getByRole('searchbox', { name: 'Search' }).closest('label')?.className).toMatch(
      TALL,
    )
    const button = await avatar()
    expect(button.querySelector('span')?.className).toMatch(/h-11 w-11/)

    await openAccountMenu()
    for (const row of within(sheet()).getAllByRole('link')) expect(row.className).toMatch(TALL)
    expect(within(sheet()).getByRole('button', { name: 'Log out' }).className).toMatch(TALL)
  })

  it('does the same for the narrower wide bar and the phone bar', async () => {
    renderShell({ large: false })
    const search = await screen.findByRole('button', { name: 'Search' })
    expect(search.className).toMatch(/(h|size)-11/)

    await userEvent.setup().click(search)
    expect(screen.getByRole('button', { name: 'Cancel' }).className).toMatch(TALL)
  })

  it('keeps the phone sheet rows at 48px and its Close at 48px', async () => {
    renderShell({ phone: true })
    await openAccountMenu()

    for (const row of within(sheet()).getAllByRole('link')) {
      expect(row.className).toMatch(/min-h-12/)
    }
    expect(within(sheet()).getByRole('button', { name: 'Close' }).className).toMatch(/h-12/)
  })
})

describe('Account sheet, as documented', () => {
  it('closes when focus tabs out of the wide popover', async () => {
    pretendOpfs()
    renderShell()
    const user = await openAccountMenu()

    await user.keyboard('{End}')
    expect(screen.getByRole('button', { name: 'Log out' })).toHaveFocus()
    await user.tab()
    await flushMotion()

    expect(screen.queryByRole('dialog', { name: 'Account' })).not.toBeInTheDocument()
  })

  it('is not modal on a wide screen', async () => {
    renderShell()
    await openAccountMenu()

    expect(sheet()).not.toHaveAttribute('aria-modal')
  })

  it('leaves focus on a focusable thing clicked outside it', async () => {
    renderShell()
    const user = await openAccountMenu()
    const field = screen.getByRole('searchbox', { name: 'Search' })

    await user.click(field)
    await flushMotion()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(screen.queryByRole('dialog', { name: 'Account' })).not.toBeInTheDocument()
    expect(field).toHaveFocus()
  })

  it('closes on a route change', async () => {
    const { router } = renderShell()
    await openAccountMenu()

    await act(async () => {
      await router.navigate('/schedule')
    })
    await flushMotion()

    expect(screen.queryByRole('dialog', { name: 'Account' })).not.toBeInTheDocument()
  })

  it('closes on a switch between the phone and the wide chrome', async () => {
    renderShell({ phone: true })
    await openAccountMenu()
    expect(sheet()).toHaveAttribute('aria-modal', 'true')

    act(() => {
      setMediaQuery(PHONE_MEDIA_QUERY, false)
      setMediaQuery(LARGE_MEDIA_QUERY, true)
    })
    await flushMotion()

    expect(screen.queryByRole('dialog', { name: 'Account' })).not.toBeInTheDocument()
    expect(await screen.findByRole('searchbox', { name: 'Search' })).toBeInTheDocument()
  })
})

describe('Route transition wrapper', () => {
  function recordingShell(path = '/') {
    const calls: unknown[][] = []
    const shell = renderShell({
      path,
      beforeWrap: (base) => {
        const inner = base.navigate.bind(base)
        base.navigate = ((...args: Parameters<typeof inner>) => {
          calls.push(args)
          return inner(...args)
        }) as typeof base.navigate
      },
    })
    return { ...shell, calls }
  }

  it('keeps replace and state', async () => {
    const { router, calls } = recordingShell()
    await screen.findByRole('navigation', { name: 'Main' })

    await act(async () => {
      await router.navigate('/schedule', { replace: true, state: { from: 'test' } })
    })

    expect(calls.at(-1)).toEqual([
      '/schedule',
      { replace: true, state: { from: 'test' }, viewTransition: false },
    ])
    expect(router.state.historyAction).toBe('REPLACE')
  })

  it('passes a history step through untouched', async () => {
    const { router, calls } = recordingShell('/schedule')
    await screen.findByRole('navigation', { name: 'Main' })

    await act(async () => {
      await router.navigate(-1)
    })

    expect(calls.at(-1)).toEqual([-1])
  })

  it("lets a caller's own viewTransition win", async () => {
    const { router, calls } = recordingShell()
    await screen.findByRole('navigation', { name: 'Main' })

    await act(async () => {
      await router.navigate('/schedule', { viewTransition: true })
    })

    expect(calls.at(-1)).toEqual(['/schedule', { viewTransition: true }])
  })
})

describe('Safe areas on a phone', () => {
  it('keeps the tab bar above the home indicator and the content clear of the tab bar', async () => {
    renderShell({ phone: true })

    const tabs = await screen.findByRole('navigation', { name: 'Main' })
    expect(tabs.className).toContain('bottom-[calc(env(safe-area-inset-bottom,0px)+14px)]')
    // 46px tabs + 10px padding + 14px gap = 70px; 104px leaves room for the last row.
    expect(screen.getByRole('main').className).toContain(
      'pb-[calc(104px+env(safe-area-inset-bottom))]',
    )
  })

  it('keeps the top bar under the notch', async () => {
    renderShell({ phone: true })

    const header = (await screen.findByRole('link', { name: LOGO_LABEL })).closest('header')
    expect(header?.className).toContain('pt-[calc(env(safe-area-inset-top)+12px)]')
  })
})
