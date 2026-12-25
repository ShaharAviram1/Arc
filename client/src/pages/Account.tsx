import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Field, FormError } from '@/components/AuthShell'
import { buttonClass, CARD_CLASS, cx } from '@/components/ui'
import { ApiError } from '@/lib/api'
import {
  asSentence,
  authErrorMessage,
  errorDetail,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  useChangePassword,
  useMe,
  waitPhrase,
} from '@/lib/auth'

type FieldName = 'current' | 'new' | 'confirm' | null

interface FormProblem {
  field: FieldName
  message: string
}

const CHANGED =
  'Password changed. Every other device signed in to your account has been signed out; this one stays signed in.'

/** What a refused change says, and which field it is about. */
function changeProblem(error: unknown): FormProblem {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 400:
        return { field: 'current', message: 'Your current password is not right.' }
      case 422: {
        const detail = errorDetail(error)
        return {
          field: 'new',
          message: detail === null ? 'Choose a different password.' : asSentence(detail),
        }
      }
      case 429:
        return {
          field: null,
          message:
            error.retryAfter === null
              ? 'Too many attempts. Try again in a little while.'
              : `Too many attempts. Try again in ${waitPhrase(error.retryAfter)}.`,
        }
    }
  }
  return { field: null, message: authErrorMessage(error) }
}

/**
 * The account page (spec FR-E4), reached from the account sheet: change the
 * password while signed in. The server checks the current one (a wrong one is
 * a 400, rate-limited like sign-in) and, on success, ends every **other**
 * session of the account; this one stays.
 */
export function Account() {
  const { data: me } = useMe()
  const change = useChangePassword()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [problem, setProblem] = useState<FormProblem | null>(null)
  const [changed, setChanged] = useState(false)
  const currentRef = useRef<HTMLInputElement>(null)
  const newRef = useRef<HTMLInputElement>(null)
  const confirmRef = useRef<HTMLInputElement>(null)

  // Focus the field the complaint is about (a new object each time, so the
  // same complaint twice still moves focus).
  useEffect(() => {
    if (problem?.field === 'current') currentRef.current?.focus()
    else if (problem?.field === 'new') newRef.current?.focus()
    else if (problem?.field === 'confirm') confirmRef.current?.focus()
  }, [problem])

  function edited() {
    setProblem(null)
    setChanged(false)
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setChanged(false)
    if (current === '') {
      setProblem({ field: 'current', message: 'Enter your current password.' })
      return
    }
    if (next.length < MIN_PASSWORD_LENGTH) {
      setProblem({
        field: 'new',
        message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`,
      })
      return
    }
    if (next.length > MAX_PASSWORD_LENGTH) {
      setProblem({
        field: 'new',
        message: `Password must be at most ${MAX_PASSWORD_LENGTH} characters.`,
      })
      return
    }
    if (next !== confirm) {
      setProblem({ field: 'confirm', message: 'Passwords do not match.' })
      return
    }
    setProblem(null)
    change.mutate(
      { current, new: next },
      {
        onSuccess: () => {
          setCurrent('')
          setNext('')
          setConfirm('')
          setChanged(true)
        },
        onError: (error) => {
          setProblem(changeProblem(error))
        },
      },
    )
  }

  const errorIdFor = (field: Exclude<FieldName, null>) =>
    problem?.field === field ? 'account-error' : null

  return (
    <section className="mx-auto max-w-5xl">
      <h1 className="font-display text-[40px] leading-[1.08] font-semibold tracking-[-0.028em] text-text">
        Account
      </h1>
      {me ? <p className="mt-2 text-[16px] text-soft">Signed in as {me.email}</p> : null}

      <div className={cx(CARD_CLASS, 'mt-8 max-w-[440px] p-7')}>
        <h2 className="font-display text-[20px] leading-tight font-semibold tracking-[-0.02em] text-text">
          Change password
        </h2>
        <p className="mt-2 text-[14px] leading-[1.55] text-soft">
          Changing it signs every other device out of your account. This one stays signed in.
        </p>

        <form className="mt-6" onSubmit={handleSubmit} noValidate>
          {/* For a password manager: whose password this is. */}
          <input
            type="text"
            name="username"
            autoComplete="username"
            value={me?.email ?? ''}
            readOnly
            hidden
          />

          <Field
            id="account-current"
            label="Current password"
            name="current-password"
            type="password"
            autoComplete="current-password"
            required
            ref={currentRef}
            value={current}
            onChange={(event) => {
              setCurrent(event.target.value)
              edited()
            }}
            errorId={errorIdFor('current')}
          />

          <Field
            id="account-new"
            className="mt-4"
            label="New password"
            name="new-password"
            type="password"
            autoComplete="new-password"
            required
            ref={newRef}
            value={next}
            onChange={(event) => {
              setNext(event.target.value)
              edited()
            }}
            hint={`At least ${MIN_PASSWORD_LENGTH} characters.`}
            errorId={errorIdFor('new')}
          />

          <Field
            id="account-confirm"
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
              edited()
            }}
            errorId={errorIdFor('confirm')}
          />

          {problem === null ? null : <FormError id="account-error">{problem.message}</FormError>}
          {changed ? (
            <p role="status" className="mt-4 text-[14px] leading-[1.55] text-accent-bright">
              {CHANGED}
            </p>
          ) : null}

          <button
            type="submit"
            className={buttonClass('primary', 'mt-7')}
            disabled={change.isPending}
          >
            {change.isPending ? 'Changing…' : 'Change password'}
          </button>
        </form>
      </div>
    </section>
  )
}
