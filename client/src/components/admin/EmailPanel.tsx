/**
 * Account email, for the admin (spec FR-E1, FR-E3; M22 T12b).
 *
 * Whether Arc can send mail, how it is set up — host, port, TLS mode and the
 * sender, never the password (`GET /api/admin/email` does not have it) — and
 * a test message to the admin's own address. The test is a job
 * (`POST /api/admin/email/test`, 202), so the panel says it was queued and
 * where to watch it, never that it arrived.
 */

import { InlineError, Notice, panelClass, Pill, SectionHeading } from '@/components/admin/ui'
import { subtleButtonClass } from '@/components/admin/styles'
import { adminErrorMessage, useEmailStatus, useSendTestEmail, type EmailStatus } from '@/lib/admin'

const NOT_CONFIGURED =
  'Set SMTP_HOST and SMTP_FROM in the server’s environment to email password resets and ' +
  'invites. Until then, reset links and invites are copied and passed on by hand, and ' +
  'self-service “Forgot password” is off.'

function Facts({ status }: { status: EmailStatus }) {
  const rows: [string, string][] = [
    ['Host', status.host ?? '—'],
    ['Port', String(status.port)],
    ['TLS', status.tls],
    ['From', status.from ?? '—'],
  ]
  return (
    <dl className="mt-3 grid grid-cols-[minmax(4.5rem,auto)_1fr] gap-x-4 gap-y-1.5 text-[14px]">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-soft">{label}</dt>
          <dd className="min-w-0 break-words text-text">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

export function EmailPanel() {
  const status = useEmailStatus()
  const test = useSendTestEmail()

  return (
    <section className="mt-10" aria-labelledby="account-email-heading">
      <div id="account-email-heading">
        <SectionHeading>Account email</SectionHeading>
      </div>
      <div className={`mt-4 ${panelClass}`}>
        {status.isPending ? (
          <p role="status" className="text-[14px] text-soft">
            Checking the email setup…
          </p>
        ) : status.isError ? (
          <InlineError message={adminErrorMessage(status.error)} />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Pill tone={status.data.configured ? 'ok' : 'warn'}>
                {status.data.configured ? 'configured' : 'not configured'}
              </Pill>
            </div>
            {status.data.configured ? (
              <>
                <Facts status={status.data} />
                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    className={subtleButtonClass}
                    disabled={test.isPending}
                    onClick={() => {
                      test.mutate()
                    }}
                  >
                    {test.isPending ? 'Queueing…' : 'Send a test email'}
                  </button>
                </div>
                {test.isSuccess ? (
                  <Notice className="mt-2">
                    Test email queued as job #{test.data.job_id}, to your own address. If it does
                    not arrive, look at that job in Jobs.
                  </Notice>
                ) : null}
                {test.isError ? (
                  <InlineError className="mt-2" message={adminErrorMessage(test.error)} />
                ) : null}
              </>
            ) : (
              <p className="mt-3 max-w-[66ch] text-[14px] leading-[1.55] text-soft">
                {NOT_CONFIGURED}
              </p>
            )}
          </>
        )}
      </div>
    </section>
  )
}
