import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, Navigate, useParams } from 'react-router-dom'
import { AuthShell, Field, FormError } from '@/components/AuthShell'
import { AuthPending } from '@/components/RequireAuth'
import { buttonClass, cx, FOCUS_RING } from '@/components/ui'
import {
  authErrorMessage,
  browserTimezone,
  isEmailTaken,
  isStatus,
  MIN_PASSWORD_LENGTH,
  useAcceptInvite,
  useInvite,
} from '@/lib/auth'

type InviteField = 'email' | 'password' | 'confirm'

function formatExpiry(value: string): string | null {
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) return null
  return at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

export function Invite() {
  const { token = '' } = useParams<{ token: string }>()
  const invite = useInvite(token)
  const accept = useAcceptInvite(token)

  const [typedEmail, setTypedEmail] = useState<string | null>(null)
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [clientError, setClientError] = useState<string | null>(null)
  // Which field the complaint is about, so focus can go there and the field
  // can name the complaint in `aria-describedby`. A fresh object per submit.
  const [errorField, setErrorField] = useState<{ name: InviteField } | null>(null)
  const emailRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const confirmRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (errorField === null) return
    const target =
      errorField.name === 'email'
        ? emailRef
        : errorField.name === 'confirm'
          ? confirmRef
          : passwordRef
    target.current?.focus()
  }, [errorField])

  // Accepting logs the new account in, so there is somewhere to go.
  if (accept.isSuccess) return <Navigate to="/" replace />

  if (invite.isPending) return <AuthPending />

  if (invite.isError || !invite.data) {
    // A 404 really does mean "used up or never existed" (the server answers
    // 404 for every bad token on purpose). Anything else — a 500, an offline
    // browser — is about Arc, not about the link, and saying "invite not
    // valid" makes people throw away a link that still works.
    const spent = isStatus(invite.error, 404) || !invite.isError
    return (
      <AuthShell
        title={spent ? 'Invite not valid' : 'Could not check that invite'}
        subtitle={
          spent
            ? 'This invite link is invalid or has already been used.'
            : authErrorMessage(invite.error)
        }
      >
        <Link className={buttonClass('secondary', 'w-full')} to="/login">
          Go to sign in
        </Link>
      </AuthShell>
    )
  }

  const fixedEmail = invite.data.email
  const emailValue = typedEmail ?? fixedEmail ?? ''
  const expiry = formatExpiry(invite.data.expires_at)

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()

    const email = emailValue.trim()
    if (fixedEmail === null && email === '') {
      setClientError('Enter your email address.')
      setErrorField({ name: 'email' })
      return
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      setClientError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`)
      setErrorField({ name: 'password' })
      return
    }
    if (password !== confirm) {
      setClientError('Passwords do not match.')
      setErrorField({ name: 'confirm' })
      return
    }

    setClientError(null)
    setErrorField(null)
    accept.mutate(
      {
        ...(fixedEmail === null ? { email } : {}),
        password,
        timezone: browserTimezone(),
      },
      {
        onError: (error) => {
          // A taken or mismatched address is about the email; a password the
          // server refused (422) is about the password; the rest about neither.
          if (isStatus(error, 409)) setErrorField({ name: 'email' })
          else if (isStatus(error, 422)) setErrorField({ name: 'password' })
        },
      },
    )
  }

  const conflict = isEmailTaken(accept.error)
  const serverError = accept.isError ? authErrorMessage(accept.error) : null
  const shownError = clientError !== null || serverError !== null
  /** The error id for the field the shown complaint is about, else `null`. */
  const errorIdFor = (field: InviteField) =>
    shownError && errorField?.name === field ? 'invite-error' : null

  return (
    <AuthShell
      title="Set up your account"
      subtitle={
        expiry
          ? `Choose a password to finish creating your Arc account. This invite expires ${expiry}.`
          : 'Choose a password to finish creating your Arc account.'
      }
    >
      <form onSubmit={handleSubmit} noValidate>
        <Field
          id="invite-email"
          label="Email"
          name="email"
          type="email"
          autoComplete="username"
          required
          ref={emailRef}
          readOnly={fixedEmail !== null}
          value={emailValue}
          onChange={(event) => {
            setTypedEmail(event.target.value)
          }}
          hint={fixedEmail !== null ? 'This invite is tied to this address.' : undefined}
          errorId={errorIdFor('email')}
        />

        <Field
          id="invite-password"
          className="mt-4"
          label="Password"
          name="new-password"
          type="password"
          autoComplete="new-password"
          required
          ref={passwordRef}
          value={password}
          onChange={(event) => {
            setPassword(event.target.value)
            // The complaint was about what was typed; typing answers it.
            setClientError(null)
          }}
          hint={`At least ${MIN_PASSWORD_LENGTH} characters.`}
          errorId={errorIdFor('password')}
        />

        <Field
          id="invite-confirm"
          className="mt-4"
          label="Confirm password"
          name="confirm-password"
          type="password"
          autoComplete="new-password"
          required
          ref={confirmRef}
          value={confirm}
          onChange={(event) => {
            setConfirm(event.target.value)
            setClientError(null)
          }}
          errorId={errorIdFor('confirm')}
        />

        {clientError !== null ? <FormError id="invite-error">{clientError}</FormError> : null}
        {clientError === null && serverError !== null ? (
          <FormError id="invite-error">
            {serverError}
            {conflict ? (
              <>
                {' '}
                <Link
                  className={cx('rounded-sm text-accent-bright underline', FOCUS_RING)}
                  to="/login"
                >
                  Sign in instead.
                </Link>
              </>
            ) : null}
          </FormError>
        ) : null}

        <button
          type="submit"
          className={buttonClass('primary', 'mt-7 w-full')}
          disabled={accept.isPending}
        >
          {accept.isPending ? 'Creating account…' : 'Create account'}
        </button>
      </form>
    </AuthShell>
  )
}
