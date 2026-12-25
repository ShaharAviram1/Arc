import { QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createQueryClient } from '@/lib/queryClient'
import { Account } from '@/pages/Account'
import {
  callTo,
  jsonBodyOf,
  mockApi,
  requestsMade,
  TEST_USER,
  type MockRoutes,
} from '@/test/apiMock'

const ME: MockRoutes = { 'GET /api/auth/me': { body: TEST_USER } }

function renderAccount() {
  const client = createQueryClient()
  const router = createMemoryRouter([{ path: '/account', element: <Account /> }], {
    initialEntries: ['/account'],
  })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

async function change(current: string, next: string, confirm = next) {
  const user = userEvent.setup()
  await user.type(await screen.findByLabelText('Current password'), current)
  await user.type(screen.getByLabelText('New password'), next)
  await user.type(screen.getByLabelText('Confirm new password'), `${confirm}{Enter}`)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Account: change password', () => {
  it('labels its fields for a password manager', async () => {
    mockApi(ME)
    renderAccount()

    expect(await screen.findByRole('heading', { name: 'Account' })).toBeInTheDocument()
    expect(screen.getByLabelText('Current password')).toHaveAttribute(
      'autocomplete',
      'current-password',
    )
    expect(screen.getByLabelText('New password')).toHaveAttribute('autocomplete', 'new-password')
    expect(screen.getByLabelText('Confirm new password')).toHaveAttribute(
      'autocomplete',
      'new-password',
    )
    expect(screen.getByText(/signs every other device out/)).toBeInTheDocument()
  })

  it('changes it, says other devices were signed out, and clears the form', async () => {
    const fetchMock = mockApi({ ...ME, 'POST /api/auth/password': { status: 204 } })
    renderAccount()
    await change('oldpassword1', 'newpassword1')

    expect(await screen.findByRole('status')).toHaveTextContent(
      /Password changed\. Every other device signed in to your account has been signed out/,
    )
    expect(jsonBodyOf(callTo(fetchMock, '/api/auth/password'))).toEqual({
      current: 'oldpassword1',
      new: 'newpassword1',
    })
    expect(screen.getByLabelText('Current password')).toHaveValue('')
    expect(screen.getByLabelText('New password')).toHaveValue('')
  })

  it('puts a wrong current password (400) on the current field', async () => {
    mockApi({
      ...ME,
      'POST /api/auth/password': {
        status: 400,
        body: { detail: 'your current password is not right' },
      },
    })
    renderAccount()
    await change('wrongpassword', 'newpassword1')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your current password is not right.',
    )
    const field = screen.getByLabelText('Current password')
    expect(field).toHaveFocus()
    expect(field).toHaveAttribute('aria-describedby', 'account-error')
    expect(field).toHaveAttribute('aria-invalid', 'true')
    // Still signed in: a 400 is not a 401.
    expect(screen.getByRole('heading', { name: 'Account' })).toBeInTheDocument()
  })

  it('puts the server password rule (422) on the new password', async () => {
    mockApi({
      ...ME,
      'POST /api/auth/password': {
        status: 422,
        body: { detail: 'password must be at most 128 characters' },
      },
    })
    renderAccount()
    await change('oldpassword1', 'newpassword1')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Password must be at most 128 characters.',
    )
    expect(screen.getByLabelText('New password')).toHaveFocus()
  })

  it('says when to try again after the rate limit', async () => {
    mockApi({
      ...ME,
      'POST /api/auth/password': {
        status: 429,
        body: { detail: 'too many password change attempts' },
        headers: { 'Retry-After': '45' },
      },
    })
    renderAccount()
    await change('oldpassword1', 'newpassword1')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Too many attempts. Try again in 45 seconds.',
    )
  })

  it('checks the rule and the confirmation before asking the server', async () => {
    const fetchMock = mockApi(ME)
    renderAccount()
    await change('oldpassword1', 'short')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Password must be at least 10 characters.',
    )
    expect(screen.getByLabelText('New password')).toHaveFocus()

    const user = userEvent.setup()
    await user.clear(screen.getByLabelText('New password'))
    await user.type(screen.getByLabelText('New password'), 'newpassword1')
    await user.clear(screen.getByLabelText('Confirm new password'))
    await user.type(screen.getByLabelText('Confirm new password'), 'newpassword2{Enter}')

    expect(await screen.findByRole('alert')).toHaveTextContent('Passwords do not match.')
    expect(screen.getByLabelText('Confirm new password')).toHaveFocus()
    expect(requestsMade(fetchMock)).not.toContain('POST /api/auth/password')
  })

  it('disables the button while the change is in flight', async () => {
    let release: (value: Response) => void = () => undefined
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string, init?: RequestInit) => {
        if (input === '/api/auth/password' && init?.method === 'POST') {
          return new Promise<Response>((resolve) => {
            release = resolve
          })
        }
        return Promise.resolve(
          new Response(JSON.stringify(TEST_USER), {
            headers: { 'Content-Type': 'application/json' },
          }),
        )
      }),
    )
    renderAccount()
    await change('oldpassword1', 'newpassword1')

    expect(await screen.findByRole('button', { name: 'Changing…' })).toBeDisabled()
    release(new Response(null, { status: 204 }))
    expect(await screen.findByRole('button', { name: 'Change password' })).toBeEnabled()
  })
})
