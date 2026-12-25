import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { authMeQueryKey, RESET_LINK_DEAD } from '@/lib/auth'
import { createQueryClient } from '@/lib/queryClient'
import { ResetPassword } from '@/pages/ResetPassword'
import { jsonBodyOf, mockApi, requestsMade, TEST_USER, type MockRoutes } from '@/test/apiMock'

const TOKEN = 'rst-9f8e7d6c5b4a'
const INFO = `GET /api/auth/password/reset/${TOKEN}`
const SUBMIT = `POST /api/auth/password/reset/${TOKEN}`
const LIVE: MockRoutes = {
  'GET /api/auth/options': { body: { password_reset_email: true } },
  [INFO]: { body: { email: 'viewer@example.com', expires_at: '2026-12-25T12:00:00Z' } },
}

function renderReset() {
  const client = createQueryClient()
  const router = createMemoryRouter(
    [
      { path: '/reset-password/:token', element: <ResetPassword /> },
      { path: '/reset-password', element: <ResetPassword /> },
      { path: '/', element: <p>Home stub</p> },
      { path: '/forgot-password', element: <p>Forgot stub</p> },
      { path: '/login', element: <p>Login stub</p> },
    ],
    { initialEntries: [`/reset-password/${TOKEN}`] },
  )
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return { client }
}

async function choose(password: string, confirm: string) {
  const user = userEvent.setup()
  await user.type(await screen.findByLabelText('New password'), password)
  await user.type(screen.getByLabelText('Confirm new password'), `${confirm}{Enter}`)
}

let consoleSpies: MockInstance[] = []

beforeEach(() => {
  // The browser's own address bar, as a reset email opens it.
  window.history.replaceState(null, '', `/reset-password/${TOKEN}`)
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
    vi.spyOn(console, method),
  )
})

afterEach(() => {
  // Nothing the page did may have written the token to the console.
  for (const spy of consoleSpies) {
    for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(TOKEN)
    spy.mockRestore()
  }
  window.history.replaceState(null, '', '/')
  vi.unstubAllGlobals()
})

describe('ResetPassword', () => {
  it('shows the account and takes the token out of the address bar', async () => {
    mockApi(LIVE)
    renderReset()

    const email = await screen.findByLabelText('Email')
    expect(email).toHaveValue('viewer@example.com')
    expect(email).toHaveAttribute('readonly')
    expect(email).toHaveAttribute('autocomplete', 'username')
    expect(screen.getByLabelText('New password')).toHaveAttribute('autocomplete', 'new-password')
    expect(window.location.pathname).toBe('/reset-password')
    expect(window.location.href).not.toContain(TOKEN)
  })

  it('says the server sentence for a dead link and offers a new one', async () => {
    mockApi({ ...LIVE, [INFO]: { status: 404, body: { detail: RESET_LINK_DEAD } } })
    renderReset()

    expect(
      await screen.findByText('This link has expired or was already used. Ask for a new one.'),
    ).toBeInTheDocument()
    expect(await screen.findByRole('link', { name: 'Ask for a new link' })).toHaveAttribute(
      'href',
      '/forgot-password',
    )
    expect(screen.queryByLabelText('New password')).not.toBeInTheDocument()
    expect(window.location.href).not.toContain(TOKEN)
  })

  it('points at the admin for a dead link while email is not configured', async () => {
    mockApi({
      'GET /api/auth/options': { body: { password_reset_email: false } },
      [INFO]: { status: 404, body: { detail: RESET_LINK_DEAD } },
    })
    renderReset()

    expect(
      await screen.findByText('Forgot your password? Ask the admin for a reset link.'),
    ).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Ask for a new link' })).not.toBeInTheDocument()
  })

  it('does not call a link dead when the server could not be asked', async () => {
    mockApi({
      ...LIVE,
      [INFO]: { status: 429, body: { detail: 'too many' }, headers: { 'Retry-After': '20' } },
    })
    renderReset()

    expect(await screen.findByText('Could not check that link')).toBeInTheDocument()
    expect(screen.getByText('Too many attempts, try again in 20 seconds.')).toBeInTheDocument()
  })

  it('holds a short password to the invite rule, before asking the server', async () => {
    const fetchMock = mockApi(LIVE)
    renderReset()
    await choose('short', 'short')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Password must be at least 10 characters.',
    )
    const field = screen.getByLabelText('New password')
    expect(field).toHaveFocus()
    expect(field.getAttribute('aria-describedby')).toContain('reset-error')
    expect(requestsMade(fetchMock)).not.toContain(SUBMIT)
  })

  it('refuses a mismatch on the confirmation field', async () => {
    const fetchMock = mockApi(LIVE)
    renderReset()
    await choose('longenoughpw', 'longenoughpx')

    expect(await screen.findByRole('alert')).toHaveTextContent('Passwords do not match.')
    expect(screen.getByLabelText('Confirm new password')).toHaveFocus()
    expect(requestsMade(fetchMock)).not.toContain(SUBMIT)
  })

  it('shows the server password rule (422) on the new password', async () => {
    mockApi({
      ...LIVE,
      [SUBMIT]: { status: 422, body: { detail: 'password must be at most 128 characters' } },
    })
    renderReset()
    await choose('longenoughpw', 'longenoughpw')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Password must be at most 128 characters.',
    )
    expect(screen.getByLabelText('New password')).toHaveFocus()
  })

  it('turns into the dead-link page when the link dies before it is used', async () => {
    mockApi({ ...LIVE, [SUBMIT]: { status: 404, body: { detail: RESET_LINK_DEAD } } })
    renderReset()
    await choose('longenoughpw', 'longenoughpw')

    expect(await screen.findByText(RESET_LINK_DEAD)).toBeInTheDocument()
    expect(await screen.findByRole('link', { name: 'Ask for a new link' })).toBeInTheDocument()
  })

  it('signs in and goes home on success', async () => {
    const fetchMock = mockApi({ ...LIVE, [SUBMIT]: { body: TEST_USER } })
    const { client } = renderReset()
    await choose('longenoughpw', 'longenoughpw')

    expect(await screen.findByText('Home stub')).toBeInTheDocument()
    expect(client.getQueryData(authMeQueryKey)).toEqual(TEST_USER)
    expect(requestsMade(fetchMock)).toContain(SUBMIT)
    // The token travels in the path the server defines, never a query string.
    for (const request of requestsMade(fetchMock)) expect(request).not.toContain('?')
  })

  it('sends only the new password', async () => {
    const fetchMock = mockApi({ ...LIVE, [SUBMIT]: { body: TEST_USER } })
    renderReset()
    await choose('longenoughpw', 'longenoughpw')
    await screen.findByText('Home stub')

    const call = fetchMock.mock.calls.find(
      ([input, init]) =>
        typeof input === 'string' && input.endsWith(TOKEN) && init?.method === 'POST',
    )
    expect(jsonBodyOf(call?.[1])).toEqual({ password: 'longenoughpw' })
  })
})
