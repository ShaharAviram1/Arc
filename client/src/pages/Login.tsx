import { useRef, useState, type FormEvent } from 'react'
import { Link, Navigate, useLocation } from 'react-router-dom'
import { AuthShell, Field, FormError } from '@/components/AuthShell'
import { buttonClass, cx, FOCUS_RING } from '@/components/ui'
import { ASK_ADMIN_FOR_RESET, authErrorMessage, useAuthOptions, useLogin, useMe } from '@/lib/auth'

/** A string field of an untyped router-state object, or '' when it is absent. */
function stringField(source: object, key: string): string {
  if (!(key in source)) return ''
  const value: unknown = (source as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

/**
 * `RequireAuth` stashes the whole blocked `location` in `location.state.from`.
 * Router state is untyped, so it is narrowed by hand, reassembled, and then
 * resolved against our own origin: anything that lands somewhere else
 * (`//evil.com`, `/\evil.com`, `http://x`, `javascript:…`) is not a path on
 * this site and must never become a redirect. A same-origin target keeps its
 * query and hash so a deep link survives the round trip through login.
 */
function redirectTarget(state: unknown): string {
  if (typeof state !== 'object' || state === null || !('from' in state)) return '/'
  const from: unknown = state.from
  if (typeof from !== 'object' || from === null || !('pathname' in from)) return '/'
  const pathname = stringField(from, 'pathname')
  if (pathname === '') return '/'

  const origin = window.location.origin
  let url: URL
  try {
    url = new URL(pathname + stringField(from, 'search') + stringField(from, 'hash'), origin)
  } catch {
    return '/'
  }

  if (url.origin !== origin) return '/'
  if (url.pathname === '/login') return '/'
  return url.pathname + url.search + url.hash
}

export function Login() {
  const location = useLocation()
  const state: unknown = location.state
  const { data: me } = useMe()
  const { data: options } = useAuthOptions()
  const login = useLogin()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const passwordRef = useRef<HTMLInputElement>(null)

  const target = redirectTarget(state)

  // Covers both "already had a session" and "just logged in": the login
  // mutation writes the user into the `me` cache, which re-renders us here.
  if (me) return <Navigate to={target} replace />

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    login.mutate(
      { email, password },
      {
        // Focus goes back to the password: the field to retype after a wrong
        // guess, and the one the error is tied to.
        onError: () => {
          passwordRef.current?.focus()
        },
      },
    )
  }

  const errorId = login.isError ? 'login-error' : null

  return (
    <AuthShell
      title="Sign in"
      subtitle="Arc is invite-only — there is no sign-up. Ask an admin for an invite link."
    >
      <form onSubmit={handleSubmit} noValidate>
        <Field
          id="login-email"
          label="Email"
          name="email"
          type="email"
          autoComplete="username"
          autoFocus
          required
          value={email}
          onChange={(event) => {
            setEmail(event.target.value)
          }}
          errorId={errorId}
        />

        <Field
          id="login-password"
          className="mt-4"
          label="Password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
          ref={passwordRef}
          value={password}
          onChange={(event) => {
            setPassword(event.target.value)
          }}
          errorId={errorId}
        />

        {/* Which of the two depends on whether Arc can send email (FR-E1);
            nothing until the server has said, rather than a guess. */}
        {options?.password_reset_email === true ? (
          <p className="mt-2.5 text-right text-[14px]">
            <Link
              to="/forgot-password"
              className={cx('rounded-sm text-accent-bright hover:underline', FOCUS_RING)}
            >
              Forgot password?
            </Link>
          </p>
        ) : options?.password_reset_email === false ? (
          <p className="mt-2.5 text-[13px] text-muted">{ASK_ADMIN_FOR_RESET}</p>
        ) : null}

        {login.isError ? (
          <FormError id="login-error">{authErrorMessage(login.error)}</FormError>
        ) : null}

        <button
          type="submit"
          className={buttonClass('primary', 'mt-7 w-full')}
          disabled={login.isPending}
        >
          {login.isPending ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </AuthShell>
  )
}
