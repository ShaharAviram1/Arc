/**
 * Reset password, for one account (spec FR-E3, M22 T12b).
 *
 * The admin chooses **Copy a link** or **Email it** (the second only while
 * `GET /api/admin/email` says email is configured) and how long the link
 * lives, 1–72 hours, 24 by default — the server's own bounds
 * (`arc/api/users.py`, `PasswordResetCreate`).
 *
 * A copied link carries the one-time token, so it is handled like the invite
 * link and more strictly: the mutation lives inside this dialog's body
 * (`useCreatePasswordReset`, `gcTime: 0`), so the answer exists only while
 * the dialog is open — it is never written to the query cache, never logged,
 * and closing the dialog (which unmounts the body and resets the mutation)
 * is the end of it. Reopening starts a fresh form; the old link is not shown
 * again, and making a new one kills it on the server.
 */

import { useEffect, useId, useState } from 'react'
import { Dialog } from '@/components/admin/jobs/Dialog'
import { InlineError, Notice } from '@/components/admin/ui'
import { inputClass, primaryButtonClass, subtleButtonClass } from '@/components/admin/styles'
import { cx, FIELD_ERROR_CLASS, LABEL_CLASS } from '@/components/ui'
import {
  RESET_DEFAULT_HOURS,
  RESET_EMAIL_OFF,
  RESET_MAX_HOURS,
  RESET_MIN_HOURS,
  RESET_SHOWN_ONCE,
  adminErrorMessage,
  useCreatePasswordReset,
  type AdminAccount,
  type PasswordResetCreated,
  type ResetDelivery,
} from '@/lib/admin'

/** The lifetime as a whole number of hours in range, or null with the reason. */
function parseHours(text: string): { hours: number | null; error: string | null } {
  const value = Number(text)
  if (text.trim() === '' || !Number.isInteger(value)) {
    return { hours: null, error: 'Enter a whole number of hours.' }
  }
  if (value < RESET_MIN_HOURS || value > RESET_MAX_HOURS) {
    return {
      hours: null,
      error: `Between ${String(RESET_MIN_HOURS)} and ${String(RESET_MAX_HOURS)} hours.`,
    }
  }
  return { hours: value, error: null }
}

/** "2026-09-11 10:00 UTC" — when the link stops working, read in one place. */
function expiryLabel(iso: string): string {
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return iso
  return `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

function CopiedLink({ created, onDone }: { created: PasswordResetCreated; onDone: () => void }) {
  const [copied, setCopied] = useState<boolean | null>(null)
  const url = created.url ?? ''

  async function copy() {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <Notice>Reset link made. It works until {expiryLabel(created.expires_at)}.</Notice>
      <p className="text-[14px] font-medium text-soft">{RESET_SHOWN_ONCE}</p>
      <code
        aria-label="Reset link"
        className="block overflow-x-auto rounded-[12px] border-[0.5px] border-hairline bg-[var(--arc-surface-input)] px-3.5 py-3 font-mono text-[13px] whitespace-nowrap text-text"
      >
        {url}
      </code>
      <div className="flex flex-wrap justify-end gap-2">
        <button
          type="button"
          className={subtleButtonClass}
          onClick={() => {
            void copy()
          }}
        >
          Copy link
        </button>
        <button type="button" className={primaryButtonClass} onClick={onDone}>
          Done
        </button>
      </div>
      {copied === null ? null : copied ? (
        <Notice>Copied to the clipboard.</Notice>
      ) : (
        <InlineError message="Could not reach the clipboard. Select the link above and copy it by hand." />
      )}
    </div>
  )
}

function ResetForm({
  user,
  emailConfigured,
  onClose,
}: {
  user: AdminAccount
  emailConfigured: boolean
  onClose: () => void
}) {
  const create = useCreatePasswordReset()
  const { reset } = create
  const [deliver, setDeliver] = useState<ResetDelivery>('link')
  const [hoursText, setHoursText] = useState(String(RESET_DEFAULT_HOURS))
  const hoursId = useId()
  const hoursErrorId = useId()
  const name = useId()
  const { hours, error: hoursError } = parseHours(hoursText)
  // Email may have been switched off between opening and choosing.
  const delivery: ResetDelivery = emailConfigured ? deliver : 'link'

  // The answer goes with the dialog: nothing of it outlives the body.
  useEffect(() => reset, [reset])

  if (create.data?.url != null) {
    return <CopiedLink created={create.data} onDone={onClose} />
  }
  if (create.data?.emailed === true) {
    return (
      <div className="flex flex-col gap-3">
        <Notice>
          The reset link is being emailed to {user.email}. It works until{' '}
          {expiryLabel(create.data.expires_at)}; if it does not arrive, the send is in Jobs.
        </Notice>
        <div className="flex justify-end">
          <button type="button" className={primaryButtonClass} onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    )
  }

  return (
    <form
      className="flex flex-col gap-4 text-[14px] leading-[1.55] text-text"
      onSubmit={(event) => {
        event.preventDefault()
        if (hours === null || create.isPending) return
        create.mutate({ id: user.id, body: { deliver: delivery, expires_in_hours: hours } })
      }}
    >
      <p className="text-soft">
        The password stays as it is until the link is used; using it signs {user.email} out
        everywhere. Making a new link ends any earlier one.
      </p>
      {emailConfigured ? (
        <fieldset className="flex flex-col gap-1.5">
          <legend className="mb-1 text-[13px] text-soft">How it reaches them</legend>
          {(
            [
              ['link', 'Copy a link'],
              ['email', `Email it to ${user.email}`],
            ] as const
          ).map(([value, label]) => (
            <label key={value} className="flex min-h-11 cursor-pointer items-center gap-3">
              <input
                type="radio"
                name={name}
                value={value}
                checked={deliver === value}
                className="accent-accent"
                onChange={() => {
                  setDeliver(value)
                }}
              />
              {label}
            </label>
          ))}
        </fieldset>
      ) : (
        <p className="text-[13px] text-soft">{RESET_EMAIL_OFF}</p>
      )}
      <div className="flex flex-col gap-1">
        <label htmlFor={hoursId} className={LABEL_CLASS}>
          Valid for (hours)
        </label>
        <input
          id={hoursId}
          type="number"
          inputMode="numeric"
          min={RESET_MIN_HOURS}
          max={RESET_MAX_HOURS}
          step={1}
          value={hoursText}
          aria-invalid={hoursError !== null}
          aria-describedby={hoursError === null ? undefined : hoursErrorId}
          className={cx(inputClass, 'w-32')}
          onChange={(event) => {
            setHoursText(event.target.value)
          }}
        />
        {hoursError === null ? null : (
          <p id={hoursErrorId} className={FIELD_ERROR_CLASS}>
            {hoursError}
          </p>
        )}
      </div>
      {create.isError ? <InlineError message={adminErrorMessage(create.error)} /> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={subtleButtonClass} onClick={onClose}>
          Cancel
        </button>
        <button
          type="submit"
          className={primaryButtonClass}
          disabled={hours === null || create.isPending}
        >
          {create.isPending
            ? 'Working…'
            : delivery === 'email'
              ? 'Email the link'
              : 'Make the link'}
        </button>
      </div>
    </form>
  )
}

export function PasswordResetDialog({
  open,
  user,
  emailConfigured,
  onClose,
}: {
  open: boolean
  user: AdminAccount
  emailConfigured: boolean
  onClose: () => void
}) {
  return (
    <Dialog open={open} onClose={onClose} title={`Reset the password of ${user.email}`}>
      <ResetForm user={user} emailConfigured={emailConfigured} onClose={onClose} />
    </Dialog>
  )
}
