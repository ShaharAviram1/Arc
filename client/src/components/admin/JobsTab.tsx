/**
 * The job queue (spec §4.10 FR-D3, §7 "admin page exposes queue depths",
 * roadmap M14), with full job control since M22 (FR-D6): filters by type,
 * status and stuck; per-row Run now, Cancel, Stop, Release and Retry where the
 * type's policy allows them (`jobs/JobActions.tsx`); a detail drawer
 * (`jobs/JobDrawer.tsx`); the recurring sweeps with Run now
 * (`jobs/RecurringPanel.tsx`); and pausing a type, with a chip naming every
 * paused type (`jobs/TypesPanel.tsx`). Every sentence about what a control
 * does or why it is refused is the server's (`GET /api/jobs/types`, a 409's
 * `detail`), not this page's.
 *
 * Every background action in Arc is a job (`arc/services/jobs`), so this table
 * is the answer to most operational questions: why an episode is not moving,
 * whether the worker is alive, what failed and with what message. It polls
 * every fifteen seconds while the tab is open — a job moves on the worker's
 * clock, not the admin's — and stops when the tab is left, because the queries
 * unmount with it.
 *
 * `last_error` is truncated with an expander rather than wrapped: an ffmpeg
 * stderr tail is a screen of text, and a table where one row is a page is a
 * table nobody scans; the drawer has the whole of it.
 */

import { useState } from 'react'
import { ErrorState } from '@/components/ErrorState'
import { InlineError, SectionHeading, TableScroll, tdClass, thClass } from '@/components/admin/ui'
import { inputClass, subtleButtonClass } from '@/components/admin/styles'
import { JobActions } from '@/components/admin/jobs/JobActions'
import { JobDrawer } from '@/components/admin/jobs/JobDrawer'
import { RecurringPanel } from '@/components/admin/jobs/RecurringPanel'
import { PausedTypesChip, TypesPanel } from '@/components/admin/jobs/TypesPanel'
import { JOB_STATUS_TONES } from '@/components/admin/jobs/tones'
import { Chip, LABEL_CLASS } from '@/components/ui'
import {
  JOBS_PAGE_SIZE,
  JOB_STATUSES,
  adminErrorMessage,
  attemptsLabel,
  formatRelativeTime,
  useJobTypes,
  useJobs,
  useJobsSummary,
  type JobFilter,
  type JobRow,
  type JobStatus,
  type JobTypeInfo,
  type JobsSummary,
} from '@/lib/admin'

const EXPLANATION =
  'Everything Arc does in the background is a job: searching Nyaa, polling qBittorrent, matching a ' +
  'file, transcoding, sweeping. This refreshes itself every 15 seconds while you are on it.'

/** How much of a stack trace fits in a table cell before it stops helping. */
const ERROR_PREVIEW = 120

/** Counts by status, plus whether anything is running them at all. */
function SummaryStrip({ summary }: { summary: JobsSummary }) {
  const backlog = Object.entries(summary.by_type_pending).filter(([, count]) => count > 0)

  // The summary is the tab's headline, so it sits on a card of its own rather
  // than floating as a loose row of pills above the filters.
  return (
    <div className="mt-5 flex flex-col gap-3 rounded-card border-[0.5px] border-[var(--arc-border)] bg-[var(--arc-surface)] p-[18px]">
      <div className="flex flex-wrap items-center gap-2">
        {JOB_STATUSES.map((status) => (
          <Chip key={status} tone={JOB_STATUS_TONES[status]}>
            {status}: {summary.by_status[status]}
          </Chip>
        ))}
        <Chip tone={summary.worker.alive ? 'ready' : 'failed'}>
          {summary.worker.alive ? 'worker alive' : 'worker not responding'}
        </Chip>
        <span className="text-[13px] text-[var(--arc-text-muted)]">
          {summary.worker.heartbeat_at === null
            ? 'no heartbeat yet'
            : `last heartbeat ${formatRelativeTime(summary.worker.heartbeat_at)}`}
        </span>
      </div>
      {backlog.length === 0 ? null : (
        <p className="text-[13px] text-[var(--arc-text-muted)]">
          Pending by type:{' '}
          {backlog.map(([type, count]) => `${type} (${String(count)})`).join(' · ')}
        </p>
      )}
    </div>
  )
}

/** The three timestamps that matter, in the order a job passes through them. */
function Timings({ job }: { job: JobRow }) {
  const rows: [string, string | null][] = [
    ['runs', job.started_at === null && job.finished_at === null ? job.run_after : null],
    ['started', job.started_at],
    ['finished', job.finished_at],
  ]

  return (
    <div className="flex flex-col gap-0.5 text-[13px] whitespace-nowrap text-[var(--arc-text-muted)]">
      {rows.map(([label, at]) =>
        at === null ? null : (
          <span key={label}>
            {label} {formatRelativeTime(at)}
          </span>
        ),
      )}
    </div>
  )
}

/** The failure, short by default. Nothing at all when the job did not fail. */
function LastError({ job }: { job: JobRow }) {
  const [open, setOpen] = useState(false)
  const text = job.last_error

  if (text === null || text === '') {
    return <span className="text-[13px] text-[var(--arc-text-muted)]">—</span>
  }

  const long = text.length > ERROR_PREVIEW

  return (
    <div className="min-w-0">
      <p className="max-w-md text-[13px] break-words text-[var(--arc-error)]">
        {open || !long ? text : `${text.slice(0, ERROR_PREVIEW)}…`}
      </p>
      {long ? (
        <button
          type="button"
          className="mt-1.5 text-[13px] text-[var(--arc-focus)] underline-offset-2 hover:underline"
          onClick={() => {
            setOpen((current) => !current)
          }}
        >
          {open ? 'Show less' : 'Show more'}
        </button>
      ) : null}
    </div>
  )
}

function JobsTable({
  jobs,
  types,
  workerAlive,
  onDetails,
}: {
  jobs: JobRow[]
  types: Map<string, JobTypeInfo>
  workerAlive: boolean
  onDetails: (job: JobRow) => void
}) {
  return (
    <TableScroll>
      <table className="min-w-full border-collapse">
        <caption className="sr-only">Jobs</caption>
        <thead>
          <tr>
            <th className={thClass}>ID</th>
            <th className={thClass}>Type</th>
            <th className={thClass}>Status</th>
            <th className={thClass}>Attempts</th>
            <th className={thClass}>Timing</th>
            <th className={thClass}>Last error</th>
            <th className={thClass}>Actions</th>
          </tr>
        </thead>
        <tbody>
          {jobs.map((job) => {
            const info = types.get(job.type)
            return (
              <tr key={job.id} className="border-t border-[var(--arc-border)]">
                <td className={`${tdClass} text-[var(--arc-text-muted)]`}>{job.id}</td>
                <td className={`${tdClass} whitespace-nowrap`}>
                  {info === undefined ? null : <span className="block">{info.label}</span>}
                  <span
                    className={
                      info === undefined
                        ? undefined
                        : 'font-mono text-[12px] text-[var(--arc-text-muted)]'
                    }
                  >
                    {job.type}
                  </span>
                </td>
                <td className={tdClass}>
                  <div className="flex flex-col items-start gap-1">
                    <Chip tone={JOB_STATUS_TONES[job.status]}>{job.status}</Chip>
                    {job.status === 'running' && job.stop_requested_at !== null ? (
                      <Chip tone="demand">stop asked</Chip>
                    ) : null}
                  </div>
                </td>
                <td className={`${tdClass} whitespace-nowrap`}>{attemptsLabel(job)}</td>
                <td className={tdClass}>
                  <Timings job={job} />
                </td>
                <td className={tdClass}>
                  <LastError job={job} />
                </td>
                <td className={tdClass}>
                  <JobActions
                    job={job}
                    info={info}
                    workerAlive={workerAlive}
                    onDetails={() => {
                      onDetails(job)
                    }}
                  />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </TableScroll>
  )
}

/** A sub-heading inside the tab, under the tab's own. */
function SubHeading({ children }: { children: string }) {
  return (
    <h3 className="mt-10 text-[18px] font-semibold tracking-[-0.01em] text-[var(--arc-text)]">
      {children}
    </h3>
  )
}

export function JobsTab() {
  const [filter, setFilter] = useState<JobFilter>({
    status: 'all',
    type: 'all',
    offset: 0,
    stuck: false,
  })
  const [drawer, setDrawer] = useState<{ id: number | null; open: boolean }>({
    id: null,
    open: false,
  })
  const summary = useJobsSummary()
  const jobs = useJobs(filter)
  const jobTypes = useJobTypes()

  const typeList = jobTypes.data ?? []
  const typeMap = new Map(typeList.map((info) => [info.type, info]))

  // The type filter is fed by the server's policy table (FR-D6 item 8), plus
  // anything on screen or chosen that the table does not know — a row of a
  // type with no policy is still a row someone may want to find.
  const extraTypes = [
    ...new Set([
      ...(jobs.data ?? []).map((job) => job.type),
      ...(filter.type === 'all' ? [] : [filter.type]),
    ]),
  ]
    .filter((type) => !typeMap.has(type))
    .sort((a, b) => a.localeCompare(b))

  const drawerJob = (jobs.data ?? []).find((job) => job.id === drawer.id)
  const drawerTitle =
    drawer.id === null
      ? 'Job'
      : `Job #${String(drawer.id)}${
          drawerJob === undefined
            ? ''
            : ` · ${typeMap.get(drawerJob.type)?.label ?? drawerJob.type}`
        }`

  const rows = jobs.data ?? []
  const hasNext = rows.length === JOBS_PAGE_SIZE

  return (
    <div>
      <SectionHeading>Jobs</SectionHeading>
      <p className="mt-2 max-w-[66ch] text-[14px] leading-[1.55] text-[var(--arc-text-muted)]">
        {EXPLANATION}
      </p>

      {summary.data === undefined || summary.data.paused_types.length === 0 ? null : (
        <div className="mt-4">
          <PausedTypesChip paused={summary.data.paused_types} types={typeMap} />
        </div>
      )}

      {summary.isError ? (
        <InlineError className="mt-4" message={adminErrorMessage(summary.error)} />
      ) : summary.data === undefined ? null : (
        <SummaryStrip summary={summary.data} />
      )}
      {jobTypes.isError ? (
        <InlineError className="mt-4" message={adminErrorMessage(jobTypes.error)} />
      ) : null}

      <div className="mt-4 flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <label htmlFor="jobs-status" className={LABEL_CLASS}>
            Status
          </label>
          <select
            id="jobs-status"
            value={filter.status}
            className={`w-40 ${inputClass}`}
            onChange={(event) => {
              const value = event.target.value as JobStatus | 'all'
              setFilter((current) => ({ ...current, status: value, offset: 0 }))
            }}
          >
            <option value="all">All statuses</option>
            {JOB_STATUSES.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="jobs-type" className={LABEL_CLASS}>
            Type
          </label>
          <select
            id="jobs-type"
            value={filter.type}
            className={`w-56 ${inputClass}`}
            onChange={(event) => {
              const value = event.target.value
              setFilter((current) => ({ ...current, type: value, offset: 0 }))
            }}
          >
            <option value="all">All types</option>
            {typeList.map((info) => (
              <option key={info.type} value={info.type}>
                {info.label} ({info.type})
              </option>
            ))}
            {extraTypes.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <span className={LABEL_CLASS} aria-hidden>
            &nbsp;
          </span>
          <Chip
            active={filter.stuck}
            onClick={() => {
              setFilter((current) => ({ ...current, stuck: !current.stuck, offset: 0 }))
            }}
          >
            Stuck only
          </Chip>
        </div>
      </div>
      {filter.stuck ? (
        <p className="mt-2 max-w-[66ch] text-[13px] text-[var(--arc-text-muted)]">
          Running jobs with a stop pending, or holding their lock for over 30 minutes while the
          worker is not responding.
        </p>
      ) : null}

      {jobs.isPending ? (
        <p role="status" className="mt-4 text-[14px] text-[var(--arc-text-muted)]">
          Loading jobs…
        </p>
      ) : jobs.isError ? (
        <ErrorState
          className="mt-4"
          message={adminErrorMessage(jobs.error)}
          pending={jobs.isFetching}
          onRetry={() => {
            void jobs.refetch()
          }}
        />
      ) : rows.length === 0 ? (
        <p className="mt-4 text-[14px] text-[var(--arc-text-muted)]">
          No jobs match that filter{filter.offset > 0 ? ' on this page' : ''}.
        </p>
      ) : (
        <div className="mt-4">
          <JobsTable
            jobs={rows}
            types={typeMap}
            workerAlive={summary.data?.worker.alive ?? true}
            onDetails={(job) => {
              setDrawer({ id: job.id, open: true })
            }}
          />
        </div>
      )}

      {filter.offset > 0 || hasNext ? (
        <div className="mt-3 flex items-center gap-2">
          <button
            type="button"
            className={subtleButtonClass}
            disabled={filter.offset === 0}
            onClick={() => {
              setFilter((current) => ({
                ...current,
                offset: Math.max(0, current.offset - JOBS_PAGE_SIZE),
              }))
            }}
          >
            Newer
          </button>
          <button
            type="button"
            className={subtleButtonClass}
            disabled={!hasNext}
            onClick={() => {
              setFilter((current) => ({ ...current, offset: current.offset + JOBS_PAGE_SIZE }))
            }}
          >
            Older
          </button>
          <span className="text-[13px] tabular-nums text-[var(--arc-text-muted)]">
            Showing {filter.offset + 1}–{filter.offset + rows.length}
          </span>
        </div>
      ) : null}

      {typeList.length === 0 ? null : (
        <>
          <SubHeading>Recurring tasks</SubHeading>
          <p className="mt-2 max-w-[66ch] text-[14px] leading-[1.55] text-[var(--arc-text-muted)]">
            The sweeps the worker runs on a timer. Run now queues one at once, or makes a waiting
            one due; it changes when a sweep runs, never what it does.
          </p>
          <RecurringPanel types={typeList} />

          <SubHeading>Job types</SubHeading>
          <p className="mt-2 max-w-[66ch] text-[14px] leading-[1.55] text-[var(--arc-text-muted)]">
            A paused type starts no new job until it is resumed; one already running finishes.
          </p>
          <TypesPanel types={typeList} />
        </>
      )}

      <JobDrawer
        open={drawer.open}
        jobId={drawer.id}
        title={drawerTitle}
        types={typeMap}
        onClose={() => {
          setDrawer((current) => ({ ...current, open: false }))
        }}
      />
    </div>
  )
}
