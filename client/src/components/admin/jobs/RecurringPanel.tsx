/**
 * The scheduled sweeps (FR-D6 item 5): each with its schedule, its last run
 * (status and when), its next run (from the worker's schedule file; unknown
 * when the worker has not written one), and Run now.
 *
 * Run now answers three ways and each is said differently: 202 queued a new
 * row; 200 `already_queued` made the waiting one due now; 200
 * `already_running` left the running one alone. A paused type's Run now is
 * disabled with the server's reason — it would be a 409.
 */

import { useId } from 'react'
import { InlineError, Notice, panelClass } from '@/components/admin/ui'
import { JOB_STATUS_TONES } from '@/components/admin/jobs/tones'
import { Button, Chip } from '@/components/ui'
import {
  adminErrorMessage,
  formatRelativeTime,
  recurringRunMessage,
  recurringTypes,
  useRunRecurring,
  type JobTypeInfo,
} from '@/lib/admin'

function RecurringRow({ info }: { info: JobTypeInfo }) {
  const run = useRunRecurring()
  const reasonId = useId()

  return (
    <li className="flex flex-col gap-2 border-t-[0.5px] border-[var(--arc-border)] py-3 first:border-t-0 md:flex-row md:items-start md:justify-between">
      <div className="min-w-0">
        <p className="text-[14px] text-[var(--arc-text)]">
          {info.label}{' '}
          <span className="font-mono text-[12px] text-[var(--arc-text-muted)]">{info.type}</span>
        </p>
        <p className="mt-0.5 text-[12px] text-[var(--arc-text-muted)]">
          {info.recurring?.schedule}
        </p>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-[var(--arc-text-muted)]">
          <span className="inline-flex items-center gap-1.5">
            Last run:{' '}
            {info.last_run === null ? (
              'never'
            ) : (
              <>
                <Chip tone={JOB_STATUS_TONES[info.last_run.status]}>{info.last_run.status}</Chip>
                {info.last_run.finished_at === null
                  ? null
                  : formatRelativeTime(info.last_run.finished_at)}
              </>
            )}
          </span>
          <span>
            Next run:{' '}
            {info.paused
              ? 'paused'
              : info.next_run_at === null
                ? 'unknown'
                : formatRelativeTime(info.next_run_at)}
          </span>
        </div>
        {run.isSuccess ? <Notice className="mt-1">{recurringRunMessage(run.data)}</Notice> : null}
        {run.isError ? (
          <InlineError className="mt-1" message={adminErrorMessage(run.error)} />
        ) : null}
        {info.paused ? (
          <p id={reasonId} className="mt-1 text-[12px] text-[var(--arc-text-muted)]">
            {info.type} is paused; unpause it to run this task.
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {info.paused ? <Chip tone="airing">Paused</Chip> : null}
        <Button
          variant="chip"
          className="h-11 px-4 text-[13px]"
          disabled={run.isPending || info.paused}
          aria-describedby={info.paused ? reasonId : undefined}
          aria-label={`Run ${info.label} now`}
          onClick={() => {
            run.mutate(info.type)
          }}
        >
          {run.isPending ? 'Queueing…' : 'Run now'}
        </Button>
      </div>
    </li>
  )
}

export function RecurringPanel({ types }: { types: readonly JobTypeInfo[] }) {
  const recurring = recurringTypes(types)
  if (recurring.length === 0) return null
  return (
    <section aria-label="Recurring tasks" className={`mt-4 ${panelClass}`}>
      <ul>
        {recurring.map((info) => (
          <RecurringRow key={info.type} info={info} />
        ))}
      </ul>
    </section>
  )
}
