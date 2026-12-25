/**
 * One job in full (FR-D6 item 7): `GET /api/jobs/{id}` in a drawer — the
 * payload as the server holds it, attempts and priority, every timestamp, who
 * asked it to stop and when, the whole last error, and the run's last log
 * lines (`log_tail`, which the list never carries). Polled like the table
 * while it is open, so a job that finishes under the reader says so.
 */

import { useState, type ReactNode } from 'react'
import { InlineError, Notice } from '@/components/admin/ui'
import { Dialog } from '@/components/admin/jobs/Dialog'
import { JOB_STATUS_TONES } from '@/components/admin/jobs/tones'
import { Button, Chip } from '@/components/ui'
import {
  adminErrorMessage,
  attemptsLabel,
  formatRelativeTime,
  prettyPayload,
  useAdminUsers,
  useJobDetail,
  type JobDetail,
  type JobTypeInfo,
} from '@/lib/admin'

const PRE_CLASS =
  'max-h-72 overflow-auto rounded-[12px] border-[0.5px] border-[var(--arc-border)] bg-[rgba(0,0,0,0.35)] p-3 font-mono text-[12px] leading-[1.5] whitespace-pre-wrap break-words text-[var(--arc-text)]'

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-5 first:mt-0">
      <h3 className="mb-2 text-[12px] font-semibold tracking-[0.08em] text-[var(--arc-text-muted)] uppercase">
        {title}
      </h3>
      {children}
    </section>
  )
}

/** "2026-09-10 11:58:30 UTC · 3 minutes ago", or an em dash. */
function When({ at }: { at: string | null }) {
  if (at === null) return <span className="text-[var(--arc-text-muted)]">—</span>
  const parsed = Date.parse(at)
  const absolute = Number.isNaN(parsed)
    ? at
    : `${new Date(parsed).toISOString().slice(0, 19).replace('T', ' ')} UTC`
  return (
    <span>
      <time dateTime={at}>{absolute}</time>
      <span className="text-[var(--arc-text-muted)]"> · {formatRelativeTime(at)}</span>
    </span>
  )
}

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1.5 text-[13px]">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-[var(--arc-text-muted)]">{label}</dt>
          <dd className="min-w-0 break-words text-[var(--arc-text)]">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** The admin who asked, by address when the accounts list knows them. */
function StoppedBy({ id }: { id: number }) {
  const users = useAdminUsers()
  const email = users.data?.find((account) => account.id === id)?.email
  return <span>{email ?? `user #${String(id)}`}</span>
}

function LogTail({ text }: { text: string }) {
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null)

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setCopied('yes')
    } catch {
      setCopied('failed')
    }
  }

  return (
    <div>
      <pre aria-label="Log tail" tabIndex={0} className={PRE_CLASS}>
        {text}
      </pre>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <Button
          variant="chip"
          className="h-11 px-4 text-[13px]"
          onClick={() => {
            void copy()
          }}
        >
          Copy log
        </Button>
        {copied === 'yes' ? <Notice>Copied to the clipboard.</Notice> : null}
        {copied === 'failed' ? (
          <InlineError message="Could not reach the clipboard. Select the lines and copy them by hand." />
        ) : null}
      </div>
    </div>
  )
}

function DetailBody({ job, info }: { job: JobDetail; info: JobTypeInfo | undefined }) {
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Chip tone={JOB_STATUS_TONES[job.status]}>{job.status}</Chip>
        <span className="font-mono text-[12px] text-[var(--arc-text-muted)]">{job.type}</span>
      </div>

      <Section title="Run">
        <Facts
          rows={[
            ['Attempts', attemptsLabel(job)],
            ['Priority', String(job.priority)],
            ['Worker', job.locked_by ?? '—'],
            ['Interrupt', info === undefined ? '—' : info.stop === 'interrupt' ? 'Yes' : 'Never'],
          ]}
        />
      </Section>

      <Section title="Timestamps">
        <Facts
          rows={[
            ['Queued', <When key="c" at={job.created_at} />],
            ['Due', <When key="r" at={job.run_after} />],
            ['Locked', <When key="l" at={job.locked_at} />],
            ['Started', <When key="s" at={job.started_at} />],
            ['Finished', <When key="f" at={job.finished_at} />],
          ]}
        />
      </Section>

      {job.stop_requested_at === null ? null : (
        <Section title="Stop">
          <Facts
            rows={[
              ['Asked', <When key="a" at={job.stop_requested_at} />],
              [
                'By',
                job.stop_requested_by === null ? (
                  '—'
                ) : (
                  <StoppedBy key="b" id={job.stop_requested_by} />
                ),
              ],
            ]}
          />
        </Section>
      )}

      <Section title="Payload">
        <pre aria-label="Payload" tabIndex={0} className={PRE_CLASS}>
          {prettyPayload(job.payload)}
        </pre>
      </Section>

      <Section title="Last error">
        {job.last_error === null || job.last_error === '' ? (
          <p className="text-[13px] text-[var(--arc-text-muted)]">None.</p>
        ) : (
          <pre
            aria-label="Last error"
            tabIndex={0}
            className={`${PRE_CLASS} text-[var(--arc-error)]`}
          >
            {job.last_error}
          </pre>
        )}
      </Section>

      <Section title="Log">
        {job.log_tail === null || job.log_tail === '' ? (
          <p className="text-[13px] text-[var(--arc-text-muted)]">
            No log lines kept: Arc keeps the last 50 only for a run that did not finish done or that
            logged a warning.
          </p>
        ) : (
          <LogTail text={job.log_tail} />
        )}
      </Section>
    </div>
  )
}

function DrawerContent({ id, types }: { id: number; types: Map<string, JobTypeInfo> }) {
  const detail = useJobDetail(id)
  if (detail.isPending) {
    return (
      <p role="status" className="text-[14px] text-[var(--arc-text-muted)]">
        Loading job…
      </p>
    )
  }
  if (detail.isError) return <InlineError message={adminErrorMessage(detail.error)} />
  return <DetailBody job={detail.data} info={types.get(detail.data.type)} />
}

export function JobDrawer({
  open,
  jobId,
  title,
  types,
  onClose,
}: {
  open: boolean
  /** The job shown — kept after closing, so the drawer leaves with its content. */
  jobId: number | null
  /** The heading: "Job #103 · Search for a release". */
  title: string
  types: Map<string, JobTypeInfo>
  onClose: () => void
}) {
  return (
    <Dialog
      open={open && jobId !== null}
      onClose={onClose}
      placement="drawer"
      closeButton
      title={title}
    >
      {jobId === null ? null : <DrawerContent id={jobId} types={types} />}
    </Dialog>
  )
}
