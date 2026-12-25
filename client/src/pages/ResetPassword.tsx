import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, Navigate, useParams } from 'react-router-dom'
import { AuthShell, Field, FormError } from '@/components/AuthShell'
import { AuthPending } from '@/components/RequireAuth'
import { buttonClass } from '@/components/ui'
import { ApiError } from '@/lib/api'
import {
  ASK_ADMIN_FOR_RESET,
  asSentence,
  authErrorMessage,
  errorDetail,
  isStatus,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  RESET_LINK_DEAD,
  useAuthOptions,
  useResetInfo,
  useResetPassword,
  waitPhrase,
} from '@/lib/auth'

/** Where the address bar is left once the token has been read. */
export const RESET_PATH = '/reset-password'

type FieldName = 'password' | 'confirm' | null

interface FormProblem {
  field: FieldName
  message: string
}

/**
 * Take the token out of the address bar (spec FR-E2, §7: a token never
 * reaches a log). Straight on `history`, not through the router: a router
 * navigation would re-match the route and drop the page holding the token.
 * The router's own state object is kept, so Back and Forward still work.
 */
function stripTokenFromAddressBar(): void {
  if (window.location.pathname.startsWith(`${RESET_PATH}/`)) {
    window.history.replaceState(window.history.state, '', RESET_PATH)
  }
}

/** The way to a new link: the forgot form when email works, the admin otherwise. */
function AskForNewLink() {
  const { data: options } = useAuthOptions()
  if (options?.password_reset_email === true) {
    return (
      <div className="flex flex-col gap-3">
        <Link className={buttonClass('primary', 'w-full')} to="/forgot-password">
          Ask for a new link
        </Link>
        <Link className={buttonClass('secondary', 'w-full')} to="/login">
          Go to sign in
        </Link>
      </div>
    )
  }
  return (
    <>
      {options?.password_reset_email === false ? (
        <p className="mb-6 text-[14px] leading-[1.55] text-soft">{ASK_ADMIN_FOR_RESET}</p>
      ) : null}
      <Link className={buttonClass('secondary', 'w-full')} to="/login">
        Go to sign in
      </Link>
    </>
  )
}

function DeadLink({ detail }: { detail: string }) {
  return (
    <AuthShell title="Link expired" subtitle={detail}>
      <AskForNewLink />
    </AuthShell>
  )
}

/**
 * A password reset link (spec FR-E2, FR-E3): `/reset-password/<token>`.
 *
 * The link is checked on load; a dead one (expired, used, unknown — the server
 * does not say which, on purpose) reads the server's sentence and offers a new
 * one. A live one shows the account's address and asks for a new password
 * under the invite's rule; success signs this device in and goes Home, while
 * the server signs every other device out.
 *
 * The token is read once, kept in this component's memory, and taken out of
 * the address bar straight away. It is never logged and never put in a query
 * string.
 */
export function ResetPassword() {
  const params = useParams<{ token: string }>()
  // Read once: the address bar is rewritten below, and the token must not
  // depend on anything that could be re-read from it.
  const [token] = useState(() => params.token ?? '')
  const info = useResetInfo(token)
  const reset = useResetPassword(token)

  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [problem, setProblem] = useState<FormProblem | null>(null)
  const [linkDied, setLinkDied] = useState(false)
  const passwordRef = useRef<HTMLInputElement>(null)
  const confirmRef = useRef<HTMLInputElement>(null)

  useEffect(stripTokenFromAddressBar, [])

  useEffect(() => {
    if (problem === null) return
    if (problem.field === 'confirm') confirmRef.current?.focus()
    else passwordRef.current?.focus()
  }, [problem])

  // The reset signed this device in; Home is where a sign-in lands.
  if (reset.isSuccess) return <Navigate to="/" replace />

  if (token === '') {
    // Reloaded after the token left the address bar, or opened bare.
    return (
      <AuthShell
        title="Open your link again"
        subtitle="This page needs the link from your reset email. Open it again, or ask for a new one."
      >
        <AskForNewLink />
      </AuthShell>
    )
  }

  if (linkDied) return <DeadLink detail={RESET_LINK_DEAD} />

  if (info.isPending) return <AuthPending />

  if (info.isError) {
    // A 404 is the server's one answer for every dead link. Anything else (a
    // rate limit, a server down, no network) is about Arc, not the link, and
    // must not make someone throw away a link that still works.
    if (isStatus(info.error, 404)) {
      return <DeadLink detail={errorDetail(info.error) ?? RESET_LINK_DEAD} />
    }
    return (
      <AuthShell title="Could not check that link" subtitle={authErrorMessage(info.error)}>
        <Link className={buttonClass('secondary', 'w-full')} to="/login">
          Go to sign in
        </Link>
      </AuthShell>
    )
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (password.length < MIN_PASSWORD_LENGTH) {
      setProblem({
        field: 'password',
        message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
      })
      return
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      setProblem({
        field: 'password',
        message: `Password must be at most ${MAX_PASSWORD_LENGTH} characters.`,
      })
      return
    }
    if (password !== confirm) {
      setProblem({ field: 'confirm', message: 'Passwords do not match.' })
      return
    }
    setProblem(null)
    reset.mutate(password, {
      onError: (error) => {
        if (isStatus(error, 404)) {
          setLinkDied(true)
          return
        }
        if (isStatus(error, 422)) {
          const detail = errorDetail(error)
          setProblem({
            field: 'password',
            message: detail === null ? 'Choose a different password.' : asSentence(detail),
          })
          return
        }
        if (error instanceof ApiError && error.status === 429) {
          setProblem({
            field: null,
            message:
              error.retryAfter === null
                ? 'Too many attempts. Try again in a little while.'
                : `Too many attempts. Try again in ${waitPhrase(error.retryAfter)}.`,
          })
          return
        }
        setProblem({ field: null, message: authErrorMessage(error) })
      },
    })
  }

  const errorId = problem === null ? null : 'reset-error'

  return (
    <AuthShell
      title="Choose a new password"
      subtitle="Setting a new password signs every other device out of this account."
    >
      <form onSubmit={handleSubmit} noValidate>
        {/* The account, for the reader and for a password manager. */}
        <Field
          id="reset-email"
          label="Email"
          name="email"
          type="email"
          autoComplete="username"
          readOnly
          value={info.data.email}
        />

        <Field
          id="reset-password"
          className="mt-4"
          label="New password"
          name="new-password"
          type="password"
          autoComplete="new-password"
          autoFocus
          required
          ref={passwordRef}
          value={password}
          onChange={(event) => {
            setPassword(event.target.value)
            setProblem(null)
          }}
          hint={`At least ${MIN_PASSWORD_LENGTH} characters.`}
          errorId={problem?.field === 'password' ? errorId : null}
        />

        <Field
          id="reset-confirm"
          className="mt-4"
          label="Confirm new password"
          name="confirm-password"
          type="password"
          autoComplete="new-password"
          required
          ref={confirmRef}
          value={confirm}
          onChange={(event) => {
            setConfirm(event.target.value)
            setProblem(null)
          }}
          errorId={problem?.field === 'confirm' ? errorId : null}
        />

        {problem === null ? null : <FormError id="reset-error">{problem.message}</FormError>}

        <button
          type="submit"
          className={buttonClass('primary', 'mt-7 w-full')}
          disabled={reset.isPending}
        >
          {reset.isPending ? 'Saving…' : 'Set password and sign in'}
        </button>
      </form>
    </AuthShell>
  )
}
