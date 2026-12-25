/**
 * Users and invites (spec §4.10 FR-D1, roadmap M14).
 *
 * Two tables and a form. The rules that matter are the server's — an admin may
 * not deactivate or demote themselves, and the last active admin may not be
 * removed by anyone (`arc/api/users.py`) — and this half of it exists so that
 * the first of those never reaches the server as a 409 in the first place: the
 * viewer's own row offers neither of those two controls, and says why.
 *
 * The last-admin rule is *not* mirrored here. It is a race the client cannot
 * see (two admins, each demoting the other) and a check that would go stale the
 * moment somebody else pressed something; the 409 is the answer, and it is
 * rendered verbatim because the server's sentence is better than any invented
 * here.
 *
 * M22 (FR-E3): each active account has **Reset password** (copy a link or,
 * while email is configured, email it; `PasswordResetDialog`) and the table
 * says when its last reset email went out; an invite bound to an address may
 * be emailed instead of shown, and its row says whether it was sent; and the
 * Account email panel shows the setup with a test send (`EmailPanel`).
 *
 * The invite link is shown once and never cached. `useCreateInvite` returns it,
 * this component holds it in state, and switching tabs loses it — which is the
 * intended behaviour, not an oversight: the database keeps only the hash, so a
 * link that survived in a query cache would be a token that came back on a
 * page revisit long after the admin thought it was gone.
 */

import { useState } from 'react'
import { ErrorState } from '@/components/ErrorState'
import { EmailPanel } from '@/components/admin/EmailPanel'
import { PasswordResetDialog } from '@/components/admin/PasswordResetDialog'
import {
  ConfirmButton,
  InlineError,
  Notice,
  panelClass,
  Pill,
  SectionHeading,
  TableScroll,
  tdClass,
  thClass,
} from '@/components/admin/ui'
import { inputClass, primaryButtonClass, subtleButtonClass } from '@/components/admin/styles'
import { LABEL_CLASS } from '@/components/ui'
import {
  DEFAULT_EXPIRY_HOURS,
  INVITE_NOT_SENT_HINT,
  MAX_EXPIRY_HOURS,
  adminErrorMessage,
  isoDate,
  useAdminUsers,
  useCreateInvite,
  useDeleteInvite,
  useEmailStatus,
  useInvites,
  useUpdateUser,
  type AdminAccount,
  type InviteCreated,
  type InviteRow,
  type InviteStatus,
  type UserPatch,
} from '@/lib/admin'
import { useMe } from '@/lib/auth'

const LINK_WARNING =
  'Copy it now — it is shown once. Arc stores only a hash of the token, so if this is lost the ' +
  'invite has to be issued again.'

const INVITE_EXPLANATION =
  'An invite is a one-time link. Bind it to an address to fix who may use it, or leave the address ' +
  'blank for a link anyone with it can redeem.'

const INVITE_STATUS_TONE: Record<InviteStatus, 'ok' | 'muted' | 'warn'> = {
  pending: 'ok',
  used: 'muted',
  expired: 'warn',
}

/**
 * One account. The viewer's own row is inert for the two guarded fields (see
 * the header).
 */
function UserRow({
  user,
  isSelf,
  emailConfigured,
  onPatch,
  pending,
  error,
}: {
  user: AdminAccount
  isSelf: boolean
  emailConfigured: boolean
  onPatch: (patch: UserPatch) => void
  pending: boolean
  error: string | null
}) {
  const promoting = user.role !== 'admin'
  const [resetOpen, setResetOpen] = useState(false)

  return (
    <tr className="border-t border-hairline">
      <td className={tdClass}>
        <span className="font-medium">{user.email}</span>
        {isSelf ? <span className="ml-2 text-[13px] text-soft">(you)</span> : null}
      </td>
      <td className={tdClass}>
        <Pill tone={user.role === 'admin' ? 'busy' : 'muted'}>{user.role}</Pill>
      </td>
      <td className={tdClass}>
        <Pill tone={user.is_active ? 'ok' : 'bad'}>{user.is_active ? 'active' : 'disabled'}</Pill>
      </td>
      <td className={`${tdClass} whitespace-nowrap text-soft`}>{isoDate(user.created_at)}</td>
      <td className={`${tdClass} whitespace-nowrap text-soft`}>
        {user.last_reset_sent_at === null ? 'never' : isoDate(user.last_reset_sent_at)}
      </td>
      <td className={tdClass}>
        <div className="flex flex-wrap items-center gap-2">
          {user.is_active ? (
            <button
              type="button"
              className={subtleButtonClass}
              onClick={() => {
                setResetOpen(true)
              }}
            >
              Reset password
            </button>
          ) : null}
          {isSelf ? (
            <span className="text-[13px] text-soft">
              Your own account; another admin can change its role and access
            </span>
          ) : (
            <>
              <button
                type="button"
                className={subtleButtonClass}
                disabled={pending}
                onClick={() => {
                  onPatch({ role: promoting ? 'admin' : 'user' })
                }}
              >
                {promoting ? 'Make admin' : 'Make user'}
              </button>
              {user.is_active ? (
                <ConfirmButton
                  label="Deactivate"
                  question={`Deactivate ${user.email}?`}
                  confirmLabel="Yes, deactivate"
                  pending={pending}
                  onConfirm={() => {
                    onPatch({ is_active: false })
                  }}
                />
              ) : (
                <button
                  type="button"
                  className={subtleButtonClass}
                  disabled={pending}
                  onClick={() => {
                    onPatch({ is_active: true })
                  }}
                >
                  Reactivate
                </button>
              )}
            </>
          )}
        </div>
        {error === null ? null : <InlineError className="mt-1" message={error} />}
        {user.is_active ? (
          <PasswordResetDialog
            open={resetOpen}
            user={user}
            emailConfigured={emailConfigured}
            onClose={() => {
              setResetOpen(false)
            }}
          />
        ) : null}
      </td>
    </tr>
  )
}

function AccountsPanel() {
  const { data: me } = useMe()
  const users = useAdminUsers()
  const update = useUpdateUser()
  const email = useEmailStatus()

  if (users.isPending) {
    return (
      <p role="status" className="mt-4 text-[14px] text-soft">
        Loading accounts…
      </p>
    )
  }

  if (users.isError) {
    return (
      <ErrorState
        className="mt-3"
        message={adminErrorMessage(users.error)}
        pending={users.isFetching}
        onRetry={() => {
          void users.refetch()
        }}
      />
    )
  }

  return (
    <TableScroll>
      <table className="min-w-full border-collapse">
        <caption className="sr-only">Accounts</caption>
        <thead>
          <tr>
            <th className={thClass}>Email</th>
            <th className={thClass}>Role</th>
            <th className={thClass}>Status</th>
            <th className={thClass}>Created</th>
            <th className={thClass}>Last reset email</th>
            <th className={thClass}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {users.data.map((user) => (
            <UserRow
              key={user.id}
              user={user}
              isSelf={me?.id === user.id}
              emailConfigured={email.data?.configured === true}
              pending={update.isPending && update.variables?.id === user.id}
              error={
                update.isError && update.variables?.id === user.id
                  ? adminErrorMessage(update.error)
                  : null
              }
              onPatch={(patch) => {
                update.mutate({ id: user.id, patch })
              }}
            />
          ))}
        </tbody>
      </table>
    </TableScroll>
  )
}

/** The link, once, with the warning that says why it will not be here later. */
function CreatedInvite({
  invite,
  url,
  onDismiss,
}: {
  invite: InviteCreated
  url: string
  onDismiss: () => void
}) {
  const [copied, setCopied] = useState<boolean | null>(null)

  async function copy() {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className={`mt-4 ${panelClass}`}>
      <Notice>Invite created{invite.email === null ? '' : ` for ${invite.email}`}.</Notice>
      <p className="mt-2 text-[14px] font-medium text-soft">{LINK_WARNING}</p>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 overflow-x-auto rounded-[12px] border-[0.5px] border-hairline bg-[var(--arc-surface-input)] px-3.5 py-3 font-mono text-[13px] whitespace-nowrap text-text">
          {url}
        </code>
        <button
          type="button"
          className={subtleButtonClass}
          onClick={() => {
            void copy()
          }}
        >
          Copy link
        </button>
        <button type="button" className={subtleButtonClass} onClick={onDismiss}>
          Dismiss
        </button>
      </div>
      {copied === null ? null : copied ? (
        <Notice className="mt-2">Copied to the clipboard.</Notice>
      ) : (
        <InlineError
          className="mt-2"
          message="Could not reach the clipboard. Select the link above and copy it by hand."
        />
      )}
    </div>
  )
}

/** Shown link, emailed and sent, or emailed and not sent (with what to do). */
function InviteDelivery({ invite }: { invite: InviteRow }) {
  if (!invite.emailed) return <span className="text-[13px] text-soft">link</span>
  if (invite.sent_at !== null) {
    return (
      <span className="flex flex-col items-start gap-1">
        <Pill tone="ok">emailed</Pill>
        <span className="text-[12px] whitespace-nowrap text-soft">
          sent {isoDate(invite.sent_at)}
        </span>
      </span>
    )
  }
  return (
    <span className="flex max-w-[22rem] min-w-[15rem] flex-col items-start gap-1">
      <Pill tone="warn">not sent</Pill>
      <span className="text-[12px] leading-[1.45] text-soft">{INVITE_NOT_SENT_HINT}</span>
    </span>
  )
}

function InvitesPanel() {
  const invites = useInvites()
  const create = useCreateInvite()
  const remove = useDeleteInvite()
  const emailStatus = useEmailStatus()

  const [email, setEmail] = useState('')
  const [hours, setHours] = useState(String(DEFAULT_EXPIRY_HOURS))
  const [sendEmail, setSendEmail] = useState(false)
  const [created, setCreated] = useState<InviteCreated | null>(null)
  // "Send by email" is offered only for an address while email is configured.
  const canEmail = emailStatus.data?.configured === true && email.trim() !== ''

  function submit() {
    const trimmed = email.trim()
    create.mutate(
      {
        email: trimmed === '' ? null : trimmed,
        expires_in_hours: Number(hours),
        // Sent only when chosen, so a shown-link invite asks exactly as before.
        ...(canEmail && sendEmail ? { send_email: true } : {}),
      },
      {
        onSuccess: (invite) => {
          setCreated(invite)
          setEmail('')
          setSendEmail(false)
        },
      },
    )
  }

  return (
    <section className="mt-10">
      <SectionHeading>Invites</SectionHeading>
      <p className="mt-2 max-w-[66ch] text-[14px] leading-[1.55] text-soft">{INVITE_EXPLANATION}</p>

      <form
        className="mt-4 flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <div className="flex flex-col gap-1">
          <label htmlFor="invite-email" className={LABEL_CLASS}>
            Email (optional)
          </label>
          <input
            id="invite-email"
            type="email"
            value={email}
            placeholder="leah@example.com"
            disabled={create.isPending}
            onChange={(event) => {
              setEmail(event.target.value)
            }}
            className={`w-64 ${inputClass}`}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="invite-hours" className={LABEL_CLASS}>
            Expires in (hours)
          </label>
          <input
            id="invite-hours"
            type="number"
            min={1}
            max={MAX_EXPIRY_HOURS}
            value={hours}
            disabled={create.isPending}
            onChange={(event) => {
              setHours(event.target.value)
            }}
            className={`w-32 ${inputClass}`}
          />
        </div>
        {canEmail ? (
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-[14px] text-text">
            <input
              type="checkbox"
              checked={sendEmail}
              disabled={create.isPending}
              className="accent-accent"
              onChange={(event) => {
                setSendEmail(event.target.checked)
              }}
            />
            Send by email
          </label>
        ) : null}
        <button type="submit" className={primaryButtonClass} disabled={create.isPending}>
          {create.isPending ? 'Creating…' : 'Create invite'}
        </button>
      </form>

      {create.isError ? (
        <InlineError className="mt-2" message={adminErrorMessage(create.error)} />
      ) : null}

      {created === null ? null : created.url !== null ? (
        <CreatedInvite
          invite={created}
          url={created.url}
          onDismiss={() => {
            setCreated(null)
          }}
        />
      ) : (
        <div className={`mt-4 ${panelClass}`}>
          <Notice>
            Invite for {created.email ?? 'that address'} is being emailed. Its link is never shown
            here; the row below says when it has been sent.
          </Notice>
        </div>
      )}

      {invites.isPending ? (
        <p role="status" className="mt-4 text-[14px] text-soft">
          Loading invites…
        </p>
      ) : invites.isError ? (
        <ErrorState
          className="mt-4"
          message={adminErrorMessage(invites.error)}
          pending={invites.isFetching}
          onRetry={() => {
            void invites.refetch()
          }}
        />
      ) : invites.data.length === 0 ? (
        <p className="mt-4 text-[14px] text-soft">No invites have been issued.</p>
      ) : (
        <div className="mt-4">
          <TableScroll>
            <table className="min-w-full border-collapse">
              <caption className="sr-only">Invites</caption>
              <thead>
                <tr>
                  <th className={thClass}>Email</th>
                  <th className={thClass}>Status</th>
                  <th className={thClass}>Delivery</th>
                  <th className={thClass}>Created</th>
                  <th className={thClass}>Expires</th>
                  <th className={thClass}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {invites.data.map((invite: InviteRow) => (
                  <tr key={invite.id} className="border-t border-hairline">
                    <td className={tdClass}>{invite.email ?? 'anyone with the link'}</td>
                    <td className={tdClass}>
                      <Pill tone={INVITE_STATUS_TONE[invite.status]}>{invite.status}</Pill>
                    </td>
                    <td className={tdClass}>
                      <InviteDelivery invite={invite} />
                    </td>
                    <td className={`${tdClass} whitespace-nowrap text-soft`}>
                      {isoDate(invite.created_at)}
                    </td>
                    <td className={`${tdClass} whitespace-nowrap text-soft`}>
                      {isoDate(invite.expires_at)}
                    </td>
                    <td className={tdClass}>
                      {invite.status === 'pending' ? (
                        <button
                          type="button"
                          className={subtleButtonClass}
                          disabled={remove.isPending && remove.variables === invite.id}
                          onClick={() => {
                            remove.mutate(invite.id)
                          }}
                        >
                          Revoke
                        </button>
                      ) : (
                        <span className="text-[13px] text-soft">—</span>
                      )}
                      {remove.isError && remove.variables === invite.id ? (
                        <InlineError className="mt-1" message={adminErrorMessage(remove.error)} />
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        </div>
      )}
    </section>
  )
}

export function UsersTab() {
  return (
    <div>
      <SectionHeading>Accounts</SectionHeading>
      <p className="mt-2 max-w-[66ch] text-[14px] leading-[1.55] text-soft">
        A deactivated account is signed out on its next request and cannot sign in again. Arc keeps
        at least one active admin: the server refuses the change that would leave none.
      </p>
      <div className="mt-4">
        <AccountsPanel />
      </div>
      <InvitesPanel />
      <EmailPanel />
    </div>
  )
}
