import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FORGOT_CONFIRMATION } from '@/lib/auth'
import { createQueryClient } from '@/lib/queryClient'
import { ForgotPassword } from '@/pages/ForgotPassword'
import { callTo, jsonBodyOf, mockApi, type MockRoutes } from '@/test/apiMock'

const EMAIL_ON: MockRoutes = { 'GET /api/auth/options': { body: { password_reset_email: true } } }

function renderForgot() {
  const client = createQueryClient()
  const router = createMemoryRouter(
    [
      { path: '/forgot-password', element: <ForgotPassword /> },
      { path: '/login', element: <p>Login stub</p> },
    ],
    { initialEntries: ['/forgot-password'] },
  )
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

async function ask(address: string) {
  const user = userEvent.setup()
  await user.type(await screen.findByLabelText('Email'), `${address}{Enter}`)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ForgotPassword', () => {
  it('labels its one field for a password manager', async () => {
    mockApi(EMAIL_ON)
    renderForgot()

    const field = await screen.findByLabelText('Email')
    expect(field).toHaveAttribute('autocomplete', 'username')
    expect(field).toHaveAttribute('type', 'email')
  })

  it('shows the same confirmation for an address with an account and one without', async () => {
    // The server answers the same either way; so must the page, word for word.
    const shown: string[] = []
    for (const address of ['viewer@example.com', 'nobody@example.com']) {
      const fetchMock = mockApi({
        ...EMAIL_ON,
        'POST /api/auth/password/forgot': {
          status: 202,
          body: { detail: 'If an active account has that address, a reset link is on its way.' },
        },
      })
      renderForgot()
      await ask(address)

      expect(await screen.findByText(FORGOT_CONFIRMATION)).toBeInTheDocument()
      expect(jsonBodyOf(callTo(fetchMock, '/api/auth/password/forgot'))).toEqual({
        email: address,
      })
      shown.push(document.body.textContent)
      cleanup()
    }
    expect(shown[0]).toBe(shown[1])
  })

  it('does not read the confirmation from the answer', async () => {
    mockApi({
      ...EMAIL_ON,
      'POST /api/auth/password/forgot': { status: 202, body: { detail: 'something else' } },
    })
    renderForgot()
    await ask('viewer@example.com')

    expect(await screen.findByText(FORGOT_CONFIRMATION)).toBeInTheDocument()
    expect(screen.queryByText('something else')).not.toBeInTheDocument()
  })

  it('says when to try again after the rate limit, and keeps the form', async () => {
    mockApi({
      ...EMAIL_ON,
      'POST /api/auth/password/forgot': {
        status: 429,
        body: { detail: 'too many password reset requests' },
        headers: { 'Retry-After': '1800' },
      },
    })
    renderForgot()
    await ask('viewer@example.com')

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Too many reset requests. Try again in 30 minutes.',
    )
    const field = screen.getByLabelText('Email')
    expect(field).toHaveFocus()
    expect(field).toHaveAttribute('aria-describedby', 'forgot-error')
    expect(screen.queryByText(FORGOT_CONFIRMATION)).not.toBeInTheDocument()
  })

  it('asks for an address before sending anything', async () => {
    const fetchMock = mockApi(EMAIL_ON)
    renderForgot()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Send reset link' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Enter your email address.')
    expect(callTo(fetchMock, '/api/auth/password/forgot')).toBeUndefined()
  })

  it('points at the admin when email is not configured', async () => {
    mockApi({ 'GET /api/auth/options': { body: { password_reset_email: false } } })
    renderForgot()

    expect(
      await screen.findByText('Forgot your password? Ask the admin for a reset link.'),
    ).toBeInTheDocument()
    expect(screen.queryByLabelText('Email')).not.toBeInTheDocument()
  })
})
