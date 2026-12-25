import { QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MotionProvider } from '@/components/ui'
import { INVITE_NOT_SENT_HINT, RESET_EMAIL_OFF, RESET_SHOWN_ONCE } from '@/lib/admin'
import { createQueryClient } from '@/lib/queryClient'
import { Admin } from '@/pages/Admin'
import {
  ACCOUNTS,
  CREATED_INVITE,
  CREATED_INVITE_URL,
  DISK,
  FAILED_JOB,
  INVITES,
  JOB_TYPES,
  JOBS,
  JOBS_SUMMARY,
  LONG_ERROR,
  OFFLINE_CATALOGUE,
  OFFLINE_NEVER,
  OFFLINE_STALE,
  OTHER_USER,
  PENDING_INVITE,
  PENDING_JOB,
  QBIT,
  QBIT_DOWN,
  RETENTION_PREVIEW,
  RETENTION_PREVIEW_BATCH,
  RETENTION_REASON,
  SETTINGS,
  WANTS,
} from '@/test/adminFixtures'
import { jsonBodyOf, mockApi, requestsMade, TEST_ADMIN, type MockRoutes } from '@/test/apiMock'
import { flushMotion } from '@/test/motionFrames'

const ME = 'GET /api/auth/me'
const REVIEW_SUMMARY = 'GET /api/review/summary'
const USERS = 'GET /api/users'
const INVITES_PATH = 'GET /api/invites'
const SETTINGS_PATH = 'GET /api/settings'
const SAVE_SETTINGS = 'PUT /api/settings'
/** The one override in `SETTINGS`, and the two routes that edit it (M16). */
const OVERRIDDEN_SHOW = 'Sousou no Frieren'
const OVERRIDE_PATH = '/api/settings/overrides/700'
const SAVE_OVERRIDE = `PUT ${OVERRIDE_PATH}`
const REMOVE_OVERRIDE = `DELETE ${OVERRIDE_PATH}`
const OVERRIDE_SAVED = {
  anime_id: 700,
  title: OVERRIDDEN_SHOW,
  preferred_groups: ['SubsPlease', 'ASW'],
  resolution: '720p',
}
const OVERRIDE_REFUSED = 'must be one of 2160p, 1080p, 720p, 480p'
const JOBS_PATH = 'GET /api/jobs?limit=50&offset=0'
const JOBS_SUMMARY_PATH = 'GET /api/jobs/summary'
const JOB_TYPES_PATH = 'GET /api/jobs/types'
const DISK_PATH = 'GET /api/retention/disk'
const PREVIEW_PATH = 'GET /api/retention/preview'
const OFFLINE_PATH = 'GET /api/catalogue/offline'
const STATUS_PATH = 'GET /api/acquisition/status'
const WANTS_PATH = 'GET /api/acquisition/wants'
const QBIT_PATH = 'GET /api/acquisition/qbit'
const EMAIL_PATH = 'GET /api/admin/email'
/** `GET /api/admin/email` on a server with SMTP set up (never a password). */
const EMAIL_ON = {
  configured: true,
  host: 'smtp.example.com',
  port: 587,
  tls: 'starttls',
  from: 'Arc <arc@example.com>',
}
const EMAIL_OFF = { configured: false, host: null, port: 587, tls: 'starttls', from: null }

const RUNNING = {
  paused: false,
  storage_held: false,
  free_bytes: 50 * 1024 ** 3,
  min_free_bytes: 10 * 1024 ** 3,
  active_wants: 2,
  searching: 1,
  downloading: 1,
  dormant_entries: 0,
  waiting_shows: 0,
  slot_cap_k: 5,
  retained_bytes: 0,
}
const PAUSED = { ...RUNNING, paused: true }
/** Under the floor: the guard nobody pressed and nobody has to clear (FR-T6). */
const HELD = { ...RUNNING, storage_held: true, free_bytes: 2 * 1024 ** 3 }

/** Everything the five tabs ask for, so a test may switch between them. */
const ALL_ROUTES: MockRoutes = {
  [ME]: { body: TEST_ADMIN },
  [REVIEW_SUMMARY]: { body: { pending: 3 } },
  [USERS]: { body: ACCOUNTS },
  [INVITES_PATH]: { body: INVITES },
  [SETTINGS_PATH]: { body: SETTINGS },
  [SAVE_SETTINGS]: { body: SETTINGS },
  [JOBS_PATH]: { body: JOBS },
  [JOBS_SUMMARY_PATH]: { body: JOBS_SUMMARY },
  [JOB_TYPES_PATH]: { body: JOB_TYPES },
  [DISK_PATH]: { body: DISK },
  [PREVIEW_PATH]: { body: RETENTION_PREVIEW },
  [OFFLINE_PATH]: { body: OFFLINE_CATALOGUE },
  [STATUS_PATH]: { body: RUNNING },
  [WANTS_PATH]: { body: WANTS },
  [QBIT_PATH]: { body: QBIT },
  [EMAIL_PATH]: { body: EMAIL_OFF },
}

function renderAdmin(routes: MockRoutes = {}, entry = '/admin') {
  const fetchMock = mockApi({ ...ALL_ROUTES, ...routes })
  const router = createMemoryRouter(
    [
      { path: '/admin', element: <Admin /> },
      { path: '/review', element: <p>review page</p> },
      { path: '/anime/:id', element: <p>show page</p> },
    ],
    { initialEntries: [entry] },
  )
  render(
    <MotionProvider>
      <QueryClientProvider client={createQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </MotionProvider>,
  )
  return { fetchMock, router }
}

/**
 * The JSON body one recorded call sent.
 *
 * `callTo` matches on the path alone, which is not enough here: several of
 * these paths are read *and* written (`/api/settings`, `/api/invites`), and the
 * first call to them is always the GET that filled the page in.
 */
function bodyOf(
  fetchMock: ReturnType<typeof mockApi>,
  method: string,
  path: string,
): Record<string, unknown> {
  const call = fetchMock.mock.calls.find(
    ([input, init]) => (init?.method ?? 'GET').toUpperCase() === method && pathOf(input) === path,
  )
  return jsonBodyOf(call?.[1])
}

/** What `fetch` was called with, whichever of its three input forms it was. */
function pathOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

/** The account row for one address, once the table has arrived. */
async function accountRow(email: string): Promise<HTMLElement> {
  const table = await screen.findByRole('table', { name: 'Accounts' })
  const cell = await within(table).findByText(email)
  const row = cell.closest('tr')
  if (row === null) throw new Error(`no row for ${email}`)
  return row
}

/** The wrapper around one labelled rules field, so its own buttons scope. */
function fieldOf(label: string): HTMLElement {
  const control = screen.getByLabelText(label)
  const wrapper = control.closest('div')
  if (wrapper === null) throw new Error(`no field wrapper for ${label}`)
  return wrapper
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Admin — the page and its tabs', () => {
  it('opens on Users, names the five tabs, and points at the review queue', async () => {
    renderAdmin()

    expect(screen.getByRole('heading', { level: 1, name: 'Admin' })).toBeInTheDocument()
    for (const label of ['Users', 'Rules', 'Jobs', 'Storage', 'Acquisition']) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument()
    }
    expect(screen.getByRole('button', { name: 'Users' })).toHaveAttribute('aria-pressed', 'true')
    // M15: the tab bar is a chip row, 44px pills, not bordered boxes.
    for (const label of ['Users', 'Rules', 'Jobs', 'Storage', 'Acquisition']) {
      expect(screen.getByRole('button', { name: label })).toHaveClass('h-11', 'rounded-full')
    }
    expect(await screen.findByRole('heading', { name: 'Accounts' })).toBeInTheDocument()

    // FR-D4: the count and the way in, not a second copy of the queue.
    expect(await screen.findByText(/3 files are waiting in the match-review queue/)).toBeVisible()
    expect(screen.getByRole('link', { name: 'Open the review queue' })).toHaveAttribute(
      'href',
      '/review',
    )
  })

  it('writes the chosen tab into ?tab= and renders it', async () => {
    const { router } = renderAdmin()

    await userEvent.click(screen.getByRole('button', { name: 'Jobs' }))

    expect(router.state.location.search).toBe('?tab=jobs')
    expect(await screen.findByRole('table', { name: 'Jobs' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Jobs' })).toHaveAttribute('aria-pressed', 'true')

    await userEvent.click(screen.getByRole('button', { name: 'Storage' }))
    expect(router.state.location.search).toBe('?tab=storage')
    expect(await screen.findByRole('heading', { name: 'Next sweep' })).toBeInTheDocument()
  })

  it('opens the tab named in the URL', async () => {
    renderAdmin({}, '/admin?tab=acquisition')
    expect(await screen.findByRole('heading', { name: 'Active wants' })).toBeInTheDocument()
  })

  it('falls back to the first tab when ?tab= is not one of the five', async () => {
    renderAdmin({}, '/admin?tab=not-a-tab')
    expect(await screen.findByRole('heading', { name: 'Accounts' })).toBeInTheDocument()
  })
})

describe('Admin — Users (FR-D1)', () => {
  it('lists accounts with role and status, and leaves the viewer’s own row alone', async () => {
    renderAdmin()

    const self = await accountRow('admin@example.com')
    expect(within(self).getByText('(you)')).toBeInTheDocument()
    expect(within(self).getByText(/Your own account/)).toBeInTheDocument()
    expect(within(self).queryByRole('button', { name: 'Deactivate' })).not.toBeInTheDocument()
    expect(within(self).queryByRole('button', { name: 'Make user' })).not.toBeInTheDocument()

    const other = await accountRow('leah@example.com')
    expect(within(other).getByText('user')).toBeInTheDocument()
    expect(within(other).getByText('active')).toBeInTheDocument()
    expect(within(other).getByText('2026-08-14')).toBeInTheDocument()

    const disabled = await accountRow('sam@example.com')
    expect(within(disabled).getByText('disabled')).toBeInTheDocument()
    expect(within(disabled).getByRole('button', { name: 'Reactivate' })).toBeInTheDocument()
  })

  it('asks before deactivating, then patches is_active false', async () => {
    const { fetchMock } = renderAdmin({
      'PATCH /api/users/5': { body: { ...OTHER_USER, is_active: false } },
    })

    const row = await accountRow('leah@example.com')
    await userEvent.click(within(row).getByRole('button', { name: 'Deactivate' }))

    // Nothing has been sent yet: the question comes first.
    expect(requestsMade(fetchMock)).not.toContain('PATCH /api/users/5')
    expect(within(row).getByText('Deactivate leah@example.com?')).toBeInTheDocument()

    await userEvent.click(within(row).getByRole('button', { name: 'Yes, deactivate' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('PATCH /api/users/5')
    })
    expect(bodyOf(fetchMock, 'PATCH', '/api/users/5')).toEqual({ is_active: false })
  })

  it('lets a confirmation be cancelled without sending anything', async () => {
    const { fetchMock } = renderAdmin()

    const row = await accountRow('leah@example.com')
    await userEvent.click(within(row).getByRole('button', { name: 'Deactivate' }))
    await userEvent.click(within(row).getByRole('button', { name: 'Cancel' }))

    expect(within(row).getByRole('button', { name: 'Deactivate' })).toBeInTheDocument()
    expect(requestsMade(fetchMock)).not.toContain('PATCH /api/users/5')
  })

  it('reactivates a disabled account', async () => {
    const { fetchMock } = renderAdmin({
      'PATCH /api/users/6': { body: { ...OTHER_USER, id: 6, is_active: true } },
    })

    const row = await accountRow('sam@example.com')
    await userEvent.click(within(row).getByRole('button', { name: 'Reactivate' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('PATCH /api/users/6')
    })
    expect(bodyOf(fetchMock, 'PATCH', '/api/users/6')).toEqual({ is_active: true })
  })

  it('promotes with a role patch', async () => {
    const { fetchMock } = renderAdmin({
      'PATCH /api/users/5': { body: { ...OTHER_USER, role: 'admin' } },
    })

    const row = await accountRow('leah@example.com')
    await userEvent.click(within(row).getByRole('button', { name: 'Make admin' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('PATCH /api/users/5')
    })
    expect(bodyOf(fetchMock, 'PATCH', '/api/users/5')).toEqual({ role: 'admin' })
  })

  it('has no demo column or control any more (M21)', async () => {
    renderAdmin()

    const row = await accountRow('leah@example.com')
    expect(screen.queryByRole('columnheader', { name: 'Demo' })).not.toBeInTheDocument()
    expect(within(row).queryByRole('button', { name: 'Make demo' })).not.toBeInTheDocument()
    const self = await accountRow('admin@example.com')
    expect(within(self).queryByRole('button', { name: 'Make demo' })).not.toBeInTheDocument()
  })

  it('shows the server’s 409 next to the row that caused it', async () => {
    renderAdmin({
      'PATCH /api/users/5': {
        status: 409,
        body: { detail: 'at least one active admin is required' },
      },
    })

    const row = await accountRow('leah@example.com')
    await userEvent.click(within(row).getByRole('button', { name: 'Make admin' }))

    expect(await within(row).findByRole('alert')).toHaveTextContent(
      'at least one active admin is required',
    )
  })

  it('creates an invite and shows the one-time link with its warning', async () => {
    const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    const { fetchMock } = renderAdmin({
      'POST /api/invites': { status: 201, body: CREATED_INVITE },
    })

    await screen.findByRole('table', { name: 'Invites' })
    await userEvent.type(screen.getByLabelText('Email (optional)'), 'newcomer@example.com')
    fireEvent.change(screen.getByLabelText('Expires in (hours)'), { target: { value: '48' } })
    await userEvent.click(screen.getByRole('button', { name: 'Create invite' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('POST /api/invites')
    })
    expect(bodyOf(fetchMock, 'POST', '/api/invites')).toEqual({
      email: 'newcomer@example.com',
      expires_in_hours: 48,
    })

    expect(await screen.findByText(CREATED_INVITE_URL)).toBeInTheDocument()
    expect(screen.getByText(/shown once/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Copy link' }))
    expect(writeText).toHaveBeenCalledWith(CREATED_INVITE_URL)
    expect(await screen.findByText('Copied to the clipboard.')).toBeInTheDocument()
  })

  it('sends a null email when the address is left blank', async () => {
    const { fetchMock } = renderAdmin({
      'POST /api/invites': { status: 201, body: CREATED_INVITE },
    })

    await screen.findByRole('table', { name: 'Invites' })
    await userEvent.click(screen.getByRole('button', { name: 'Create invite' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('POST /api/invites')
    })
    expect(bodyOf(fetchMock, 'POST', '/api/invites')).toEqual({
      email: null,
      expires_in_hours: 168,
    })
  })

  it('revokes a pending invite and offers nothing for a used one', async () => {
    const { fetchMock } = renderAdmin({ 'DELETE /api/invites/11': { status: 204 } })

    const table = await screen.findByRole('table', { name: 'Invites' })
    const rows = within(table).getAllByRole('row')
    // Header, then the pending invite, then the used one.
    const pending = rows[1] as HTMLElement
    const used = rows[2] as HTMLElement
    expect(within(used).queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument()

    await userEvent.click(within(pending).getByRole('button', { name: 'Revoke' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('DELETE /api/invites/11')
    })
  })

  it('offers a retry when the accounts fail to load', async () => {
    const { fetchMock } = renderAdmin({ [USERS]: { status: 500, body: { detail: 'boom' } } })

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Something went wrong. Try again.')

    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
    await waitFor(() => {
      expect(requestsMade(fetchMock).filter((call) => call === USERS).length).toBeGreaterThan(1)
    })
  })
})

describe('Admin — password reset by an admin (FR-E3)', () => {
  const RESET = 'POST /api/users/5/password-reset'
  const RESET_URL = 'https://arc.example.com/reset-password/reset-tok-xyz'
  const LINK_MADE = { url: RESET_URL, expires_at: '2026-09-11T10:00:00Z', emailed: false }
  const EMAILED = { url: null, expires_at: '2026-09-13T10:00:00Z', emailed: true }

  async function openReset(routes: MockRoutes = {}) {
    const rendered = renderAdmin(routes)
    const row = await accountRow('leah@example.com')
    await userEvent.click(within(row).getByRole('button', { name: 'Reset password' }))
    const dialog = await screen.findByRole('dialog', {
      name: 'Reset the password of leah@example.com',
    })
    return { ...rendered, row, dialog }
  }

  it('offers only Copy a link, and says why, while email is not configured', async () => {
    const { dialog } = await openReset()

    expect(within(dialog).queryByRole('radio')).not.toBeInTheDocument()
    expect(within(dialog).queryByText(/Email it to/)).not.toBeInTheDocument()
    expect(dialog).toHaveTextContent(RESET_EMAIL_OFF)
    expect(within(dialog).getByRole('button', { name: 'Make the link' })).toBeEnabled()
  })

  it('shows a copied link once, with Copy, and never again after closing', async () => {
    const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const { fetchMock, row, dialog } = await openReset({
      [RESET]: { status: 201, body: LINK_MADE },
    })

    await userEvent.click(within(dialog).getByRole('button', { name: 'Make the link' }))

    expect(await within(dialog).findByText(RESET_URL)).toBeInTheDocument()
    expect(bodyOf(fetchMock, 'POST', '/api/users/5/password-reset')).toEqual({
      deliver: 'link',
      expires_in_hours: 24,
    })
    expect(dialog).toHaveTextContent(RESET_SHOWN_ONCE)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Copy link' }))
    expect(writeText).toHaveBeenCalledWith(RESET_URL)
    expect(await within(dialog).findByText('Copied to the clipboard.')).toBeInTheDocument()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Done' }))
    await flushMotion()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByText(RESET_URL)).not.toBeInTheDocument()

    // Reopening starts a fresh form: the link is not kept anywhere to show.
    await userEvent.click(within(row).getByRole('button', { name: 'Reset password' }))
    const again = await screen.findByRole('dialog')
    expect(within(again).getByRole('button', { name: 'Make the link' })).toBeInTheDocument()
    expect(screen.queryByText(RESET_URL)).not.toBeInTheDocument()
    expect(document.body.innerHTML).not.toContain('reset-tok-xyz')
  })

  it('emails the link while email is configured, with the chosen lifetime', async () => {
    const { fetchMock, dialog } = await openReset({
      [EMAIL_PATH]: { body: EMAIL_ON },
      [RESET]: { status: 202, body: EMAILED },
    })

    await userEvent.click(
      within(dialog).getByRole('radio', { name: 'Email it to leah@example.com' }),
    )
    fireEvent.change(within(dialog).getByLabelText('Valid for (hours)'), {
      target: { value: '72' },
    })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Email the link' }))

    expect(
      await within(dialog).findByText(/being emailed to leah@example\.com/),
    ).toBeInTheDocument()
    expect(bodyOf(fetchMock, 'POST', '/api/users/5/password-reset')).toEqual({
      deliver: 'email',
      expires_in_hours: 72,
    })
    expect(within(dialog).queryByRole('button', { name: 'Copy link' })).not.toBeInTheDocument()
  })

  it('keeps the lifetime between 1 and 72 hours', async () => {
    const { fetchMock, dialog } = await openReset()
    const hours = within(dialog).getByLabelText('Valid for (hours)')
    const submit = within(dialog).getByRole('button', { name: 'Make the link' })
    expect(hours).toHaveValue(24)
    expect(hours).toHaveAttribute('min', '1')
    expect(hours).toHaveAttribute('max', '72')

    for (const value of ['0', '73', '1.5', '']) {
      fireEvent.change(hours, { target: { value } })
      expect(submit).toBeDisabled()
      expect(hours).toHaveAttribute('aria-invalid', 'true')
    }
    fireEvent.change(hours, { target: { value: '1' } })
    expect(submit).toBeEnabled()
    fireEvent.change(hours, { target: { value: '72' } })
    expect(submit).toBeEnabled()
    expect(requestsMade(fetchMock)).not.toContain(RESET)
  })

  it.each([
    ['a deactivated account', 'this account is deactivated', 'link', EMAIL_OFF],
    ['email switched off since the page loaded', 'email is not configured', 'email', EMAIL_ON],
  ] as const)('shows the server’s 409 for %s inline', async (_case, detail, deliver, email) => {
    const { dialog } = await openReset({
      [EMAIL_PATH]: { body: email },
      [RESET]: { status: 409, body: { detail } },
    })

    if (deliver === 'email') {
      await userEvent.click(within(dialog).getByRole('radio', { name: /Email it to/ }))
    }
    await userEvent.click(
      within(dialog).getByRole('button', {
        name: deliver === 'email' ? 'Email the link' : 'Make the link',
      }),
    )

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(detail)
  })

  it('offers no reset for a deactivated account, and shows when the last reset email went out', async () => {
    renderAdmin()

    const disabled = await accountRow('sam@example.com')
    expect(
      within(disabled).queryByRole('button', { name: 'Reset password' }),
    ).not.toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: 'Last reset email' })).toBeInTheDocument()
    expect(within(await accountRow('leah@example.com')).getByText('2026-09-09')).toBeInTheDocument()
    expect(within(await accountRow('admin@example.com')).getByText('never')).toBeInTheDocument()
  })
})

describe('Admin — invites by email and the email setup (FR-E1, FR-E3)', () => {
  const EMAILED_INVITE = {
    id: 14,
    email: 'newcomer@example.com',
    expires_at: '2026-09-17T10:00:00Z',
    token: null,
    url: null,
    emailed: true,
  }

  it('offers Send by email only for an address while email is configured', async () => {
    renderAdmin()
    await screen.findByRole('table', { name: 'Invites' })
    await userEvent.type(screen.getByLabelText('Email (optional)'), 'newcomer@example.com')
    // The status has answered "not configured" by now.
    await screen.findByText('not configured')
    expect(screen.queryByRole('checkbox', { name: 'Send by email' })).not.toBeInTheDocument()
  })

  it('emails an invite instead of showing its link', async () => {
    const { fetchMock } = renderAdmin({
      [EMAIL_PATH]: { body: EMAIL_ON },
      'POST /api/invites': { status: 201, body: EMAILED_INVITE },
    })
    await screen.findByRole('table', { name: 'Invites' })
    await screen.findByText('configured')
    // No address, no email to send it to.
    expect(screen.queryByRole('checkbox', { name: 'Send by email' })).not.toBeInTheDocument()

    await userEvent.type(screen.getByLabelText('Email (optional)'), 'newcomer@example.com')
    await userEvent.click(screen.getByRole('checkbox', { name: 'Send by email' }))
    await userEvent.click(screen.getByRole('button', { name: 'Create invite' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('POST /api/invites')
    })
    expect(bodyOf(fetchMock, 'POST', '/api/invites')).toEqual({
      email: 'newcomer@example.com',
      expires_in_hours: 168,
      send_email: true,
    })
    expect(await screen.findByText(/is being emailed/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Copy link' })).not.toBeInTheDocument()
  })

  it('says per invite whether it was a link, emailed and sent, or not sent', async () => {
    renderAdmin({
      [INVITES_PATH]: {
        body: [
          {
            ...PENDING_INVITE,
            id: 21,
            email: 'sent@example.com',
            emailed: true,
            sent_at: '2026-09-08T10:01:00Z',
          },
          { ...PENDING_INVITE, id: 22, email: 'stuck@example.com', emailed: true, sent_at: null },
          { ...PENDING_INVITE, id: 23, email: 'link@example.com' },
        ],
      },
    })

    const table = await screen.findByRole('table', { name: 'Invites' })
    const rowFor = (email: string) => {
      const tr = within(table).getByText(email).closest('tr')
      if (tr === null) throw new Error(`no row for ${email}`)
      return tr
    }
    expect(within(rowFor('sent@example.com')).getByText('emailed')).toBeInTheDocument()
    expect(within(rowFor('sent@example.com')).getByText('sent 2026-09-08')).toBeInTheDocument()
    expect(within(rowFor('stuck@example.com')).getByText('not sent')).toBeInTheDocument()
    expect(rowFor('stuck@example.com')).toHaveTextContent(INVITE_NOT_SENT_HINT)
    expect(within(rowFor('link@example.com')).getByText('link')).toBeInTheDocument()
  })

  it('shows the email setup without a password, and queues a test message', async () => {
    const { fetchMock } = renderAdmin({
      [EMAIL_PATH]: { body: EMAIL_ON },
      'POST /api/admin/email/test': { status: 202, body: { job_id: 900 } },
    })

    const panel = await screen.findByRole('region', { name: 'Account email' })
    expect(await within(panel).findByText('configured')).toBeInTheDocument()
    expect(panel).toHaveTextContent('smtp.example.com')
    expect(panel).toHaveTextContent('587')
    expect(panel).toHaveTextContent('starttls')
    expect(panel).toHaveTextContent('Arc <arc@example.com>')
    expect(panel).not.toHaveTextContent(/password/i)

    await userEvent.click(within(panel).getByRole('button', { name: 'Send a test email' }))

    expect(await within(panel).findByRole('status')).toHaveTextContent(
      /queued as job #900.*look at that job in Jobs/,
    )
    expect(requestsMade(fetchMock)).toContain('POST /api/admin/email/test')
  })

  it('shows a 409 from the test send', async () => {
    renderAdmin({
      [EMAIL_PATH]: { body: EMAIL_ON },
      'POST /api/admin/email/test': { status: 409, body: { detail: 'email is not configured' } },
    })

    const panel = await screen.findByRole('region', { name: 'Account email' })
    await userEvent.click(await within(panel).findByRole('button', { name: 'Send a test email' }))
    expect(await within(panel).findByRole('alert')).toHaveTextContent('email is not configured')
  })

  it('says email is not configured, and offers no test', async () => {
    renderAdmin()

    const panel = await screen.findByRole('region', { name: 'Account email' })
    expect(await within(panel).findByText('not configured')).toBeInTheDocument()
    expect(panel).toHaveTextContent(/SMTP_HOST and SMTP_FROM/)
    expect(
      within(panel).queryByRole('button', { name: 'Send a test email' }),
    ).not.toBeInTheDocument()
  })
})

describe('Admin — the paused-types chip in the header (FR-D6 item 6)', () => {
  it('names the paused job types on a tab other than Jobs', async () => {
    const { fetchMock } = renderAdmin(
      { [JOBS_SUMMARY_PATH]: { body: { ...JOBS_SUMMARY, paused_types: ['compute_wants'] } } },
      '/admin?tab=rules',
    )

    expect(await screen.findByText('Paused: Recompute wants')).toBeInTheDocument()
    expect(requestsMade(fetchMock)).toContain(JOB_TYPES_PATH)
    // The Jobs tab itself is not open.
    expect(screen.queryByRole('table', { name: 'Jobs' })).not.toBeInTheDocument()
  })

  it('shows nothing, and asks for no job types, while nothing is paused', async () => {
    const { fetchMock } = renderAdmin()

    await screen.findByRole('table', { name: 'Accounts' })
    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(JOBS_SUMMARY_PATH)
    })
    expect(screen.queryByText(/^Paused:/)).not.toBeInTheDocument()
    expect(requestsMade(fetchMock)).not.toContain(JOB_TYPES_PATH)
  })
})

describe('Admin — Rules (FR-D2, FR-T5)', () => {
  async function openRules(routes: MockRoutes = {}) {
    const rendered = renderAdmin(routes, '/admin?tab=rules')
    await screen.findByLabelText('Look-ahead N')
    return rendered
  }

  it('binds to the stored values and shows every default beside them', async () => {
    await openRules()

    expect(screen.getByLabelText('Look-ahead N')).toHaveValue(3)
    expect(screen.getByLabelText('Grace days G')).toHaveValue(7)
    expect(screen.getByLabelText('Unwatched days D')).toHaveValue(21)
    expect(screen.getByLabelText('Preferred resolution')).toHaveValue('1080p')
    expect(screen.getByLabelText('Fallback resolution')).toHaveValue('720p')
    expect(screen.getByLabelText('Subtitle language')).toHaveValue('en')
    expect(screen.getByLabelText('Audio language')).toHaveValue('ja')

    expect(screen.getByText('SubsPlease')).toBeInTheDocument()
    expect(screen.getByText('Erai-raws')).toBeInTheDocument()

    // The defaults are hints, not values: N's default is 1 (M20) while it holds 3.
    expect(within(fieldOf('Look-ahead N')).getByText('Default: 1')).toBeInTheDocument()
    expect(screen.getByText('Default: none')).toBeInTheDocument()

    // The overrides are listed, and not editable until M16.
    const overrides = screen.getByRole('table', { name: 'Per-show overrides' })
    expect(within(overrides).getByText('Sousou no Frieren')).toBeInTheDocument()
    expect(within(overrides).getByText('Tsundere-Raws')).toBeInTheDocument()
  })

  it('saves only the keys that changed', async () => {
    const { fetchMock } = await openRules()

    fireEvent.change(screen.getByLabelText('Look-ahead N'), { target: { value: '4' } })
    fireEvent.change(screen.getByLabelText('Subtitle language'), { target: { value: 'es' } })
    expect(screen.getByText('2 unsaved changes')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(SAVE_SETTINGS)
    })
    expect(bodyOf(fetchMock, 'PUT', '/api/settings')).toEqual({
      look_ahead_n: 4,
      sub_lang: 'es',
    })
  })

  it('will not save when nothing has changed', async () => {
    await openRules()
    expect(screen.getByRole('button', { name: 'Save rules' })).toBeDisabled()
  })

  it('adds and removes a preferred group, and sends the whole list', async () => {
    const { fetchMock } = await openRules()

    await userEvent.click(screen.getByRole('button', { name: 'Remove Erai-raws' }))
    await userEvent.type(screen.getByLabelText('Preferred release groups'), 'Judas')
    await userEvent.click(screen.getByRole('button', { name: 'Add group' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(SAVE_SETTINGS)
    })
    expect(bodyOf(fetchMock, 'PUT', '/api/settings')).toEqual({
      preferred_groups: ['SubsPlease', 'Judas'],
    })
  })

  it('puts a field back to its default', async () => {
    await openRules()

    await userEvent.click(
      within(fieldOf('Look-ahead N')).getByRole('button', { name: 'Reset to default' }),
    )

    expect(screen.getByLabelText('Look-ahead N')).toHaveValue(1)
    expect(screen.getByText('1 unsaved change')).toBeInTheDocument()
  })

  it('renders a 422 under the field the server named', async () => {
    await openRules({
      [SAVE_SETTINGS]: {
        status: 422,
        body: {
          detail: [
            {
              loc: ['body', 'sub_lang'],
              msg: 'not a language code this server knows',
              type: 'value_error',
            },
          ],
        },
      },
    })

    fireEvent.change(screen.getByLabelText('Subtitle language'), { target: { value: 'xqz' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    const field = fieldOf('Subtitle language')
    expect(await within(field).findByRole('alert')).toHaveTextContent(
      'not a language code this server knows',
    )
    // The one message goes under its field, not doubled at the foot of the form.
    expect(screen.getAllByRole('alert')).toHaveLength(1)
  })

  it('carries the ranges the server validates against, and says them', async () => {
    await openRules()

    // The numbers `arc/services/settings.py` checks: MAX_LOOK_AHEAD for N,
    // MAX_DAYS (365, not retention/rules.py's 3650 clamp) for G and D.
    const bounds: [string, string][] = [
      ['Look-ahead N', '10'],
      ['Grace days G', '365'],
      ['Unwatched days D', '365'],
      // MAX_MIN_FREE_GB, the storage floor's ceiling (FR-T6).
      ['Free space floor (GB)', '1000'],
      // MAX_SLOT_CAP, K's ceiling (FR-A10).
      ['Shows fetching at once (per user)', '50'],
    ]
    for (const [label, max] of bounds) {
      const input = screen.getByLabelText(label)
      expect(input).toHaveAttribute('min', '0')
      expect(input).toHaveAttribute('max', max)
      // The sentence under the field is generated from the same constant, so
      // it cannot drift from what the input will actually accept.
      expect(within(fieldOf(label)).getByText(new RegExp(`Allowed: 0–${max}\\.`))).toBeVisible()
    }
  })

  it('saves the storage floor like any other rule (FR-T6)', async () => {
    const { fetchMock } = await openRules()

    fireEvent.change(screen.getByLabelText('Free space floor (GB)'), { target: { value: '25' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(SAVE_SETTINGS)
    })
    expect(bodyOf(fetchMock, 'PUT', '/api/settings')).toEqual({ min_free_gb: 25 })
  })

  it('saves the trip pack seeder floor like any other rule (FR-A12)', async () => {
    const { fetchMock } = await openRules()

    const field = screen.getByLabelText('Trip pack seeders (minimum)')
    expect(field).toHaveValue(10)
    // TRIP_PACK_MIN_SEEDERS_CEILING; at least FR-A3's own floor of one.
    expect(field).toHaveAttribute('min', '1')
    expect(field).toHaveAttribute('max', '500')
    fireEvent.change(field, { target: { value: '20' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(SAVE_SETTINGS)
    })
    expect(bodyOf(fetchMock, 'PUT', '/api/settings')).toEqual({ trip_pack_min_seeders: 20 })
  })

  it("shows M20's two rules with their bounds and saves them (FR-T1, FR-A16)", async () => {
    const { fetchMock } = await openRules()

    const grace = screen.getByLabelText('Delete after watching (hours)')
    expect(grace).toHaveValue(6)
    // MAX_WATCHED_GRACE_HOURS, a week; 0 is "at the next hourly sweep".
    expect(grace).toHaveAttribute('min', '0')
    expect(grace).toHaveAttribute('max', '168')
    expect(
      within(fieldOf('Delete after watching (hours)')).getByText(/Allowed: 0–168\./),
    ).toBeVisible()

    const seeders = screen.getByLabelText('Few seeders warning (below)')
    expect(seeders).toHaveValue(3)
    // MAX_MIN_SEEDERS_WARN; 0 never warns.
    expect(seeders).toHaveAttribute('min', '0')
    expect(seeders).toHaveAttribute('max', '100')
    expect(
      within(fieldOf('Few seeders warning (below)')).getByText(/Allowed: 0–100\./),
    ).toBeVisible()

    expect(within(fieldOf('Look-ahead N')).getByText(/halfway through it/)).toBeVisible()

    fireEvent.change(grace, { target: { value: '0' } })
    fireEvent.change(seeders, { target: { value: '5' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(SAVE_SETTINGS)
    })
    expect(bodyOf(fetchMock, 'PUT', '/api/settings')).toEqual({
      watched_grace_hours: 0,
      min_seeders_warn: 5,
    })
  })

  it('shows the three swarm rules with their bounds and saves them (FR-A1, FR-A11)', async () => {
    const { fetchMock } = await openRules()

    const slowN = screen.getByLabelText('Look-ahead for thinly seeded shows')
    expect(slowN).toHaveValue(3)
    // MAX_LOOK_AHEAD, the same ceiling as N.
    expect(slowN).toHaveAttribute('min', '0')
    expect(slowN).toHaveAttribute('max', '10')
    expect(
      within(fieldOf('Look-ahead for thinly seeded shows')).getByText(/Allowed: 0–10\./),
    ).toBeVisible()

    const thin = screen.getByLabelText('Thinly seeded (below)')
    expect(thin).toHaveValue(20)
    // MAX_SLOW_SWARM_SEEDERS; 0 means no show is ever thinly seeded.
    expect(thin).toHaveAttribute('min', '0')
    expect(thin).toHaveAttribute('max', '500')
    expect(within(fieldOf('Thinly seeded (below)')).getByText(/Allowed: 0–500\./)).toBeVisible()

    const ratio = screen.getByLabelText('Prefer a season pack (times the seeders)')
    expect(ratio).toHaveValue(3)
    // MAX_BATCH_PREFER_RATIO; 0 never prefers a pack over a single.
    expect(ratio).toHaveAttribute('min', '0')
    expect(ratio).toHaveAttribute('max', '20')
    expect(
      within(fieldOf('Prefer a season pack (times the seeders)')).getByText(/Allowed: 0–20\./),
    ).toBeVisible()

    fireEvent.change(slowN, { target: { value: '5' } })
    fireEvent.change(thin, { target: { value: '0' } })
    fireEvent.change(ratio, { target: { value: '4' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(SAVE_SETTINGS)
    })
    expect(bodyOf(fetchMock, 'PUT', '/api/settings')).toEqual({
      look_ahead_slow: 5,
      slow_swarm_seeders: 0,
      batch_prefer_ratio: 4,
    })
  })

  it('saves the per-user slot cap like any other rule (FR-A10)', async () => {
    const { fetchMock } = await openRules()

    const field = screen.getByLabelText('Shows fetching at once (per user)')
    expect(field).toHaveValue(5)
    fireEvent.change(field, { target: { value: '3' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(SAVE_SETTINGS)
    })
    expect(bodyOf(fetchMock, 'PUT', '/api/settings')).toEqual({ slot_cap_k: 3 })
    // 0 is a legal value here and means "no cap" — the opposite of N's 0.
    expect(field).toHaveAttribute('min', '0')
  })

  it('saves the batch fallback like any other rule (FR-A11)', async () => {
    const { fetchMock } = await openRules()

    const field = screen.getByLabelText('Batch fallback for finished shows')
    // Seeded on, which is what a fresh install holds.
    expect(field).toBeChecked()
    await userEvent.click(field)
    await userEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(SAVE_SETTINGS)
    })
    expect(bodyOf(fetchMock, 'PUT', '/api/settings')).toEqual({ batch_fallback: false })
    // The sentence under it says what turning it off costs, not what the
    // field is called again.
    expect(
      within(fieldOf('Batch fallback for finished shows')).getByText(/only that episode/),
    ).toBeVisible()
  })

  it('saves the open-demand cap with its bounds (FR-A14, M21)', async () => {
    const { fetchMock } = await openRules()

    const field = screen.getByLabelText('Open demands per user')
    expect(field).toHaveValue(3)
    // MAX_DEMAND_MAX_OPEN; 0 removes the cap, like K.
    expect(field).toHaveAttribute('min', '0')
    expect(field).toHaveAttribute('max', '20')
    const row = within(fieldOf('Open demands per user'))
    expect(row.getByText(/0 removes the cap\. Allowed: 0–20\./)).toBeVisible()

    fireEvent.change(field, { target: { value: '0' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(SAVE_SETTINGS)
    })
    expect(bodyOf(fetchMock, 'PUT', '/api/settings')).toEqual({ demand_max_open: 0 })
  })

  it('saves the leftover sweep dry run like any other rule (FR-T1, M21)', async () => {
    const { fetchMock } = await openRules()

    const field = screen.getByLabelText('Leftover pack files: dry run')
    // Seeded on: the log is read before the deletions are switched on.
    expect(field).toBeChecked()
    expect(
      within(fieldOf('Leftover pack files: dry run')).getByText(
        /Log leftover pack files instead of deleting them/,
      ),
    ).toBeVisible()
    await userEvent.click(field)
    await userEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(SAVE_SETTINGS)
    })
    expect(bodyOf(fetchMock, 'PUT', '/api/settings')).toEqual({ batch_sweep_dry_run: false })
  })

  it('keeps the browser from sending a number outside its range', async () => {
    const { fetchMock } = await openRules()

    // N is capped at 10 server-side; the input says so too, so the form never
    // leaves for a value the server would only bounce back.
    fireEvent.change(screen.getByLabelText('Look-ahead N'), { target: { value: '99' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    expect(requestsMade(fetchMock)).not.toContain(SAVE_SETTINGS)

    // And the same for a day count now that G and D stop at 365.
    fireEvent.change(screen.getByLabelText('Grace days G'), { target: { value: '400' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    expect(requestsMade(fetchMock)).not.toContain(SAVE_SETTINGS)
  })

  it('rebinds to what the server answers with, and says so', async () => {
    await openRules({
      [SAVE_SETTINGS]: { body: { ...SETTINGS, values: { ...SETTINGS.values, look_ahead_n: 4 } } },
    })

    fireEvent.change(screen.getByLabelText('Look-ahead N'), { target: { value: '4' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save rules' }))

    expect(await screen.findByText('Rules saved.')).toBeInTheDocument()
    expect(screen.getByLabelText('Look-ahead N')).toHaveValue(4)
    expect(screen.getByRole('button', { name: 'Save rules' })).toBeDisabled()
  })

  /* --- Per-show overrides (FR-A3, M16) --------------------------------- */

  it('edits an override in its own row', async () => {
    const { fetchMock } = await openRules({ [SAVE_OVERRIDE]: { body: OVERRIDE_SAVED } })

    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const groups = screen.getByLabelText(`Groups for ${OVERRIDDEN_SHOW}`)
    expect(groups).toHaveValue('Tsundere-Raws')
    await userEvent.clear(groups)
    await userEvent.type(groups, 'SubsPlease, subsplease , ASW')
    fireEvent.change(screen.getByLabelText(`Resolution for ${OVERRIDDEN_SHOW}`), {
      target: { value: '720p' },
    })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(SAVE_OVERRIDE)
    })
    // De-duplicated case-insensitively on the way out, exactly as the show
    // page does it and as the server would have done anyway.
    expect(bodyOf(fetchMock, 'PUT', OVERRIDE_PATH)).toEqual({
      preferred_groups: ['SubsPlease', 'ASW'],
      resolution: '720p',
    })
    // The row goes back to reading, and the settings query is refetched.
    expect(screen.queryByLabelText(`Groups for ${OVERRIDDEN_SHOW}`)).not.toBeInTheDocument()
    await waitFor(() => {
      expect(
        requestsMade(fetchMock).filter((call) => call === SETTINGS_PATH).length,
      ).toBeGreaterThan(1)
    })
  })

  it('clears both fields as a removal, since an empty override is none', async () => {
    const { fetchMock } = await openRules({ [SAVE_OVERRIDE]: { body: null } })

    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await userEvent.clear(screen.getByLabelText(`Groups for ${OVERRIDDEN_SHOW}`))
    fireEvent.change(screen.getByLabelText(`Resolution for ${OVERRIDDEN_SHOW}`), {
      target: { value: '' },
    })
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(SAVE_OVERRIDE)
    })
    expect(bodyOf(fetchMock, 'PUT', OVERRIDE_PATH)).toEqual({
      preferred_groups: null,
      resolution: null,
    })
  })

  it('puts an edited row back the way it was on Cancel', async () => {
    const { fetchMock } = await openRules()

    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await userEvent.clear(screen.getByLabelText(`Groups for ${OVERRIDDEN_SHOW}`))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    const table = screen.getByRole('table', { name: 'Per-show overrides' })
    expect(within(table).getByText('Tsundere-Raws')).toBeInTheDocument()
    expect(requestsMade(fetchMock)).not.toContain(SAVE_OVERRIDE)
  })

  it('asks before removing an override, then removes it', async () => {
    const { fetchMock } = await openRules({ [REMOVE_OVERRIDE]: { status: 204 } })

    await userEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(screen.getByText(`Remove the override for ${OVERRIDDEN_SHOW}?`)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Yes, remove' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(REMOVE_OVERRIDE)
    })
  })

  it('renders a 422 from an override edit under the field it named', async () => {
    await openRules({
      [SAVE_OVERRIDE]: {
        status: 422,
        body: {
          detail: [{ loc: ['body', 'resolution'], msg: OVERRIDE_REFUSED, type: 'value_error' }],
        },
      },
    })

    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(OVERRIDE_REFUSED)
    // Still editing: a refused save must not throw away what was typed.
    expect(screen.getByLabelText(`Groups for ${OVERRIDDEN_SHOW}`)).toBeInTheDocument()
  })

  it('says where an override comes from when there are none', async () => {
    await openRules({ [SETTINGS_PATH]: { body: { ...SETTINGS, overrides: [] } } })

    expect(screen.getByText('No per-show overrides. Add one from a show page.')).toBeInTheDocument()
    expect(screen.queryByRole('table', { name: 'Per-show overrides' })).not.toBeInTheDocument()
  })
})

describe('Admin — Jobs (FR-D3)', () => {
  async function openJobs(routes: MockRoutes = {}) {
    const rendered = renderAdmin(routes, '/admin?tab=jobs')
    await screen.findByRole('table', { name: 'Jobs' })
    return rendered
  }

  it('shows the counts, the worker, and one row per job', async () => {
    await openJobs()

    expect(screen.getByText('pending: 4')).toBeInTheDocument()
    expect(screen.getByText('done: 812')).toBeInTheDocument()
    expect(screen.getByText('worker alive')).toBeInTheDocument()
    expect(screen.getByText(/last heartbeat/)).toBeInTheDocument()
    expect(screen.getByText(/compute_wants \(1\)/)).toBeInTheDocument()

    const table = screen.getByRole('table', { name: 'Jobs' })
    expect(within(table).getByText('transcode')).toBeInTheDocument()
    expect(within(table).getByText('3/5')).toBeInTheDocument()
  })

  it('truncates a long error until it is expanded', async () => {
    await openJobs()

    expect(screen.queryByText(LONG_ERROR)).not.toBeInTheDocument()
    expect(screen.getByText(/ffmpeg exited with 1/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Show more' }))
    expect(screen.getByText(LONG_ERROR)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Show less' }))
    expect(screen.queryByText(LONG_ERROR)).not.toBeInTheDocument()
  })

  it('retries a failed job and cancels a pending one', async () => {
    const { fetchMock } = await openJobs({
      'POST /api/jobs/102/retry': { body: { ...FAILED_JOB, status: 'pending' } },
      'POST /api/jobs/101/cancel': { body: { ...PENDING_JOB, status: 'cancelled' } },
    })

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('POST /api/jobs/102/retry')
    })

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('POST /api/jobs/101/cancel')
    })
  })

  it('offers neither Retry nor Cancel for a running job, only Stop and Details', async () => {
    await openJobs()

    const table = screen.getByRole('table', { name: 'Jobs' })
    const row = within(table).getByText('search_release').closest('tr')
    expect(row).not.toBeNull()
    const names = within(row as HTMLElement)
      .getAllByRole('button')
      .map((button) => button.textContent)
    expect(names).toEqual(['Stop', 'Details'])
  })

  it('renders the server’s 409 when the job moved under the click', async () => {
    await openJobs({
      'POST /api/jobs/102/retry': {
        status: 409,
        body: { detail: 'only a failed or cancelled job can be retried' },
      },
    })

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'only a failed or cancelled job can be retried',
    )
  })

  it('puts the chosen filters in the request', async () => {
    const { fetchMock } = await openJobs({
      'GET /api/jobs?status=failed&limit=50&offset=0': { body: [FAILED_JOB] },
    })

    await userEvent.selectOptions(screen.getByLabelText('Status'), 'failed')

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('GET /api/jobs?status=failed&limit=50&offset=0')
    })
  })
})

describe('Admin — Storage (FR-D3, FR-T4)', () => {
  async function openStorage(routes: MockRoutes = {}) {
    const rendered = renderAdmin(routes, '/admin?tab=storage')
    await screen.findByRole('progressbar')
    return rendered
  }

  it('shows how full the disk is and what is retained', async () => {
    await openStorage()

    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '62')
    expect(screen.getByText(/used of/)).toBeInTheDocument()
    expect(screen.getByText('Episodes retained').nextElementSibling).toHaveTextContent('27')
    expect(screen.getByText('Renditions')).toBeInTheDocument()
  })

  it('lists what the next sweep would delete, and why', async () => {
    await openStorage()

    const table = await screen.findByRole('table', { name: 'Retention preview' })
    expect(within(table).getByText('Sousou no Frieren')).toBeInTheDocument()
    expect(within(table).getByText(RETENTION_REASON)).toBeInTheDocument()
    expect(screen.getByText(/1 episode would be deleted/)).toBeInTheDocument()
  })

  it('says how many batch file claims the sweep would release (FR-A11)', async () => {
    await openStorage({ [PREVIEW_PATH]: { body: RETENTION_PREVIEW_BATCH } })

    expect(await screen.findByText(/1 batch file claim released/)).toBeInTheDocument()
  })

  it('lists pinned shows with their bytes (FR-T8)', async () => {
    await openStorage({
      [DISK_PATH]: {
        body: {
          ...DISK,
          pinned: [
            { anime_id: 701, anime_title: 'Mushishi', users: 2, episodes: 3, bytes: 4_200_000_000 },
          ],
        },
      },
    })

    const section = screen.getByRole('region', { name: 'Pinned shows' })
    expect(within(section).getByRole('link', { name: 'Mushishi' })).toHaveAttribute(
      'href',
      '/anime/701',
    )
    expect(within(section).getByText(/3 episodes/)).toHaveTextContent('pinned by 2 users')
  })

  it('says when no show is pinned', async () => {
    await openStorage()

    expect(screen.getByText('No show is pinned.')).toBeInTheDocument()
  })

  it('lists the episodes a hold keeps past their grace (M20)', async () => {
    await openStorage({
      [PREVIEW_PATH]: {
        body: {
          ...RETENTION_PREVIEW,
          held: [
            {
              ...RETENTION_PREVIEW.episodes[0],
              episode_id: 9006,
              number: 6,
              hold: 'the show is pinned',
            },
          ],
        },
      },
    })

    expect(await screen.findByText('Kept by a hold')).toBeInTheDocument()
    expect(screen.getByText(/the show is pinned/)).toBeInTheDocument()
  })

  it('lists what the floor would evict, with the sweep’s own reason (FR-T6)', async () => {
    const reason = 'free space is below the floor; least recently watched (2026-09-01)'
    await openStorage({
      [PREVIEW_PATH]: {
        body: {
          ...RETENTION_PREVIEW,
          floor: [{ ...RETENTION_PREVIEW.episodes[0], episode_id: 9007, number: 7, reason }],
        },
      },
    })

    const section = await screen.findByRole('region', { name: 'Floor evictions' })
    expect(within(section).getByText(/episode 7/)).toBeInTheDocument()
    expect(
      within(section).getByText(new RegExp(reason.replace(/[()]/g, '\\$&'))),
    ).toBeInTheDocument()
  })

  it('shows no floor section when the disk is above the floor', async () => {
    await openStorage()

    await screen.findByRole('table', { name: 'Retention preview' })
    expect(screen.queryByRole('region', { name: 'Floor evictions' })).not.toBeInTheDocument()
  })

  it('lists the leftover pack files with their bytes and the dry-run state (M21)', async () => {
    await openStorage({
      [PREVIEW_PATH]: {
        body: {
          ...RETENTION_PREVIEW,
          leftover_files: [
            {
              path: '/data/downloads/batch/abcd/Show - 02.mkv',
              bytes: 52_428_800,
              torrent_id: 4,
              reason: 'qBittorrent has this file switched off and no episode claims it',
            },
          ],
          leftover_bytes: 52_428_800,
          batch_sweep_dry_run: true,
          leftover_checked: true,
        },
      },
    })

    const section = await screen.findByRole('region', { name: 'Leftover pack files' })
    expect(
      within(section).getByText('/data/downloads/batch/abcd/Show - 02.mkv'),
    ).toBeInTheDocument()
    expect(within(section).getByText(/switched off and no episode claims it/)).toBeInTheDocument()
    expect(within(section).getByText(/^1 file,/)).toBeInTheDocument()
    expect(within(section).getByText('Dry run: the sweep only logs these')).toBeInTheDocument()
    expect(within(section).getByRole('link', { name: /Change in Rules/ })).toHaveAttribute(
      'href',
      '/admin?tab=rules',
    )
  })

  it('says when the leftover sweep deletes, and when it has nothing', async () => {
    await openStorage({
      [PREVIEW_PATH]: {
        body: {
          ...RETENTION_PREVIEW,
          leftover_files: [],
          leftover_bytes: 0,
          batch_sweep_dry_run: false,
          leftover_checked: true,
        },
      },
    })

    const section = await screen.findByRole('region', { name: 'Leftover pack files' })
    expect(within(section).getByText('Deleting: the sweep removes these')).toBeInTheDocument()
    expect(within(section).getByText('No leftover pack files.')).toBeInTheDocument()
  })

  it('shows the leftover sweep as a dry run while RETENTION_DRY_RUN is on', async () => {
    await openStorage({
      [PREVIEW_PATH]: {
        body: {
          ...RETENTION_PREVIEW,
          dry_run: true,
          leftover_files: [],
          leftover_bytes: 0,
          batch_sweep_dry_run: false,
          leftover_checked: true,
        },
      },
    })

    const section = await screen.findByRole('region', { name: 'Leftover pack files' })
    expect(within(section).getByText('Dry run: the sweep only logs these')).toBeInTheDocument()
  })

  it('says when qBittorrent could not be asked about leftovers', async () => {
    await openStorage({
      [PREVIEW_PATH]: {
        body: { ...RETENTION_PREVIEW, leftover_files: [], leftover_checked: false },
      },
    })

    const section = await screen.findByRole('region', { name: 'Leftover pack files' })
    expect(within(section).getByText(/qBittorrent could not be asked/)).toBeInTheDocument()
  })

  it('says nothing about claims when there are none', async () => {
    await openStorage()

    expect(await screen.findByText(/1 episode would be deleted/)).toBeInTheDocument()
    expect(screen.queryByText(/batch file/)).not.toBeInTheDocument()
  })

  it('queues a sweep on demand', async () => {
    const { fetchMock } = await openStorage({
      'POST /api/retention/sweep': { status: 202, body: { ...PENDING_JOB, id: 501 } },
    })

    await userEvent.click(screen.getByRole('button', { name: 'Run retention sweep now' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('POST /api/retention/sweep')
    })
    expect(await screen.findByText(/Sweep queued as job 501/)).toBeInTheDocument()
  })

  it('asks before deleting an episode’s files, then queues the deletion', async () => {
    const { fetchMock } = await openStorage({
      'POST /api/episodes/9005/delete-files': { status: 202, body: PENDING_JOB },
    })

    await userEvent.click(await screen.findByRole('button', { name: 'Delete files' }))
    expect(requestsMade(fetchMock)).not.toContain('POST /api/episodes/9005/delete-files')
    expect(screen.getByText('Delete Sousou no Frieren episode 5?')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Yes, delete' }))
    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('POST /api/episodes/9005/delete-files')
    })
    expect(await screen.findByText('Deletion queued.')).toBeInTheDocument()
  })

  it('re-fetches an episode without asking (FR-T4)', async () => {
    const { fetchMock } = await openStorage({
      'POST /api/episodes/9005/search': { status: 202, body: PENDING_JOB },
    })

    await userEvent.click(await screen.findByRole('button', { name: 'Re-fetch' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('POST /api/episodes/9005/search')
    })
    expect(await screen.findByText('Search queued.')).toBeInTheDocument()
  })

  it('shows what the offline catalogue import loaded, and how old it is (M15.5)', async () => {
    await openStorage()

    expect(await screen.findByText('Anime database (manami)')).toBeInTheDocument()
    expect(screen.getByText(/2026-09-07 · 41,537 rows · imported 3 days ago/)).toBeInTheDocument()

    expect(screen.getByText('Id map (Fribb)')).toBeInTheDocument()
    // The ETag is shown short: the first 12 characters and no more.
    expect(screen.getByText(/^b3c1d9f4a77e · 32,281 rows/)).toBeInTheDocument()

    expect(screen.getByText('Next run: Mondays 03:30 UTC (weekly)')).toBeInTheDocument()
    expect(screen.queryByText(/Import is stale/)).not.toBeInTheDocument()
  })

  it('warns when the offline import is stale, and says how to fix it', async () => {
    await openStorage({ [OFFLINE_PATH]: { body: OFFLINE_STALE } })

    const warning = await screen.findByText(/Import is stale \(older than 14 days\)/)
    expect(warning).toHaveTextContent('or wait for Monday')
    expect(screen.getByText('python -m arc.cli import-catalogue')).toBeInTheDocument()
  })

  it('says so when the offline catalogue has never been imported', async () => {
    await openStorage({ [OFFLINE_PATH]: { body: OFFLINE_NEVER } })

    expect(
      await screen.findByText('Never imported. The worker imports it on first start.'),
    ).toBeInTheDocument()
    expect(screen.queryByText('Anime database (manami)')).not.toBeInTheDocument()
  })
})

describe('Admin — Acquisition (FR-D3)', () => {
  async function openAcquisition(routes: MockRoutes = {}) {
    const rendered = renderAdmin(routes, '/admin?tab=acquisition')
    await screen.findByRole('heading', { name: 'Active wants' })
    return rendered
  }

  it('pauses acquisition and says what a pause does not stop', async () => {
    const { fetchMock } = await openAcquisition({
      'POST /api/acquisition/pause': { body: { paused: true } },
    })

    expect(await screen.findByText('Acquisition is running.')).toBeInTheDocument()
    expect(screen.getByText(/Downloads already running still finish/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Pause acquisition' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('POST /api/acquisition/pause')
    })
  })

  it('resumes when it is paused', async () => {
    const { fetchMock } = await openAcquisition({
      [STATUS_PATH]: { body: PAUSED },
      'POST /api/acquisition/resume': { body: { paused: false } },
    })

    await userEvent.click(await screen.findByRole('button', { name: 'Resume acquisition' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('POST /api/acquisition/resume')
    })
  })

  it('lists every live want with its episode state', async () => {
    await openAcquisition()

    const table = await screen.findByRole('table', { name: 'Active wants' })
    expect(within(table).getByText('leah@example.com')).toBeInTheDocument()
    expect(within(table).getByText('Downloading')).toBeInTheDocument()
    expect(within(table).getByText('Unavailable')).toBeInTheDocument()
    expect(
      within(table).getByText('no release matched the rules after 6 attempts'),
    ).toBeInTheDocument()
  })

  it('shows qBittorrent’s version and its torrents', async () => {
    await openAcquisition()

    expect(await screen.findByText('reachable')).toBeInTheDocument()
    expect(screen.getByText('version v4.6.5')).toBeInTheDocument()

    const table = await screen.findByRole('table', { name: 'Torrents' })
    expect(within(table).getByText(/Sousou no Frieren - 06/)).toBeInTheDocument()
    expect(within(table).getByText('42%')).toBeInTheDocument()
  })

  it('marks a batch and sizes it by the files Arc asked for (FR-A11)', async () => {
    await openAcquisition()

    const table = await screen.findByRole('table', { name: 'Torrents' })
    expect(within(table).getByText(/batch · selected files only/)).toBeInTheDocument()
    // Its ``wanted_bytes``: the files Arc asked for, not the pack's payload.
    expect(within(table).getByText('2.5 GB')).toBeInTheDocument()
    // It belongs to no single episode, which is not the same as "not linked".
    expect(within(table).getByText('several')).toBeInTheDocument()
  })

  it('renders an unreachable qBittorrent as an answer, not a failed page', async () => {
    await openAcquisition({ [QBIT_PATH]: { body: QBIT_DOWN } })

    expect(await screen.findByText('unreachable')).toBeInTheDocument()
    expect(screen.getByText('connection refused: qbittorrent:8080')).toBeInTheDocument()
    expect(screen.queryByRole('table', { name: 'Torrents' })).not.toBeInTheDocument()
  })

  it('says the disk is holding acquisition, and that it lifts itself', async () => {
    await openAcquisition({ [STATUS_PATH]: { body: HELD } })

    expect(await screen.findByText('held')).toBeInTheDocument()
    expect(screen.getByText('Acquisition is held by free space.')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Acquisition is holding: 2 GB free, floor 10 GB. ' +
          'It resumes on its own when retention frees room.',
      ),
    ).toBeInTheDocument()
    // Still a pause button: a hold is not a pause, and an admin may want both.
    expect(screen.getByRole('button', { name: 'Pause acquisition' })).toBeInTheDocument()
  })

  it('reads "running" when the disk is above the floor', async () => {
    await openAcquisition()

    expect(await screen.findByText('running')).toBeInTheDocument()
    expect(screen.queryByText('held')).not.toBeInTheDocument()
  })

  it('counts the imports that are fetching nothing yet', async () => {
    await openAcquisition({ [STATUS_PATH]: { body: { ...RUNNING, dormant_entries: 414 } } })

    const stat = (await screen.findByText('Dormant imports')).closest('div') as HTMLElement
    expect(within(stat).getByText('414')).toBeInTheDocument()
    expect(screen.getByText(/fetch nothing until someone does/)).toBeInTheDocument()
  })

  it('counts the shows waiting for a slot, against the cap (FR-A10)', async () => {
    await openAcquisition({
      [STATUS_PATH]: { body: { ...RUNNING, waiting_shows: 3, slot_cap_k: 5 } },
    })

    const stat = (await screen.findByText('Waiting for a slot')).closest('div') as HTMLElement
    expect(within(stat).getByText('3 waiting · cap 5')).toBeInTheDocument()
    expect(screen.getByText(/Nothing is ever cancelled to make room/)).toBeInTheDocument()
  })

  it('says so in words when there is no cap at all', async () => {
    await openAcquisition({
      [STATUS_PATH]: { body: { ...RUNNING, waiting_shows: 0, slot_cap_k: 0 } },
    })

    const stat = (await screen.findByText('Waiting for a slot')).closest('div') as HTMLElement
    // "cap 0" would read as "nothing may fetch", which is the opposite.
    expect(within(stat).getByText('0 waiting · no cap')).toBeInTheDocument()
  })
})
