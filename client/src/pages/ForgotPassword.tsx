import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { AuthShell, Field, FormError } from '@/components/AuthShell'
import { buttonClass, cx, FOCUS_RING } from '@/components/ui'
import { ApiError } from '@/lib/api'
import {
  ASK_ADMIN_FOR_RESET,
  FORGOT_CONFIRMATION,
  isStatus,
  useAuthOptions,
  useForgotPassword,
  waitPhrase,
} from '@/lib/auth'

/** What the form says when a request was refused before it was taken. */
function forgotErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) {
    return 'Could not reach the server. Check your connection and try again.'
  }
  if (error.status === 429) {
    return error.retryAfter === null
      ? 'Too many reset requests. Try again in a little while.'
      : `Too many reset requests. Try again in ${waitPhrase(error.retryAfter)}.`
  }
  if (error.status === 422) return 'Check the address and try again.'
  return 'Something went wrong. Please try again.'
}

/**
 * "Forgot password?" (spec FR-E2). One field; once the server has taken the
 * request the page says {@link FORGOT_CONFIRMATION} — the same words whatever
 * the address, written here rather than read from the answer, so nothing on
 * the screen can tell an address with an account from one without. Only a
 * refusal before the request was taken (the rate limit, no network) is shown
 * as an error, and those are about the asker, not the address.
 */
export function ForgotPassword() {
  const { data: options } = useAuthOptions()
  const forgot = useForgotPassword()
  const [email, setEmail] = useState('')
  // An object, not a string: the same complaint twice is still a new one to focus.
  const [error, setError] = useState<{ message: string } | null>(null)
  const emailRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (error !== null) emailRef.current?.focus()
  }, [error])

  // Email is not configured: nothing would be sent, so do not pretend.
  if (options?.password_reset_email === false) {
    return (
      <AuthShell title="Reset your password" subtitle={ASK_ADMIN_FOR_RESET}>
        <Link className={buttonClass('secondary', 'w-full')} to="/login">
          Back to sign in
        </Link>
      </AuthShell>
    )
  }

  if (forgot.isSuccess) {
    return (
      <AuthShell title="Check your email" subtitle={FORGOT_CONFIRMATION}>
        <p role="status" className="text-[14px] leading-[1.55] text-soft">
          The link works once and for a limited time. If nothing arrives in a few minutes, check
          your spam folder or ask the admin for a reset link.
        </p>
        <Link className={buttonClass('secondary', 'mt-6 w-full')} to="/login">
          Back to sign in
        </Link>
      </AuthShell>
    )
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const address = email.trim()
    if (address === '') {
      setError({ message: 'Enter your email address.' })
      return
    }
    setError(null)
    forgot.mutate(address, {
      onError: (cause) => {
        setError({ message: forgotErrorMessage(cause) })
      },
    })
  }

  const limited = isStatus(forgot.error, 429)

  return (
    <AuthShell
      title="Reset your password"
      subtitle="Enter the address you sign in with and we will email you a link to choose a new password."
    >
      <form onSubmit={handleSubmit} noValidate>
        <Field
          id="forgot-email"
          label="Email"
          name="email"
          type="email"
          autoComplete="username"
          autoFocus
          required
          ref={emailRef}
          value={email}
          onChange={(event) => {
            setEmail(event.target.value)
            // A complaint about what was typed is answered by typing; a rate
            // limit is not, so it stays until the next try.
            if (!limited) setError(null)
          }}
          errorId={error === null ? null : 'forgot-error'}
        />

        {error === null ? null : <FormError id="forgot-error">{error.message}</FormError>}

        <button
          type="submit"
          className={buttonClass('primary', 'mt-7 w-full')}
          disabled={forgot.isPending}
        >
          {forgot.isPending ? 'Sending…' : 'Send reset link'}
        </button>
      </form>
      <p className="mt-5 text-center text-[14px]">
        <Link
          to="/login"
          className={cx('rounded-sm text-accent-bright hover:underline', FOCUS_RING)}
        >
          Back to sign in
        </Link>
      </p>
    </AuthShell>
  )
}
