/**
 * One job row's controls (FR-D6 items 2–4), each offered only where the
 * type's policy and the row's status allow it:
 *
 * | Status | Controls |
 * |---|---|
 * | pending | Run now (disabled, with the reason, while its type is paused), Cancel |
 * | running | Stop (a confirmation that names the cleanup, or — for a type that is never interrupted — the reason and what Release will allow after 60 s); Release once the server's rule opens it |
 * | failed, cancelled | Retry |
 *
 * Every sentence about *why* comes from `GET /api/jobs/types`. Every refusal
 * the server answers (409, 404, 422) is shown under the row with its own
 * `detail`, because between the render and the click the worker may have
 * claimed, finished or released the row. A control is disabled while its own
 * request is in flight; the lists refetch when it settles (`lib/admin.ts`).
 */

import { useEffect, useId, useRef, useState } from 'react'
import { InlineError } from '@/components/admin/ui'
import { Dialog } from '@/components/admin/jobs/Dialog'
import { Button, buttonClass, cx, FIELD_ERROR_CLASS, inputClass } from '@/components/ui'
import {
  RELEASE_DUPLICATE_WARNING,
  RELEASE_LATER,
  adminErrorMessage,
  canCancel,
  canRetry,
  canRunNow,
  canStop,
  isReleasable,
  releaseOpensAt,
  typePausedReason,
  useCancelJob,
  useReleaseJob,
  useRetryJob,
  useRunJobNow,
  useStopJob,
  type JobRow,
  type JobTypeInfo,
  type ReleaseThen,
} from '@/lib/admin'

const ACTION_CLASS = 'h-11 px-4 text-[13px]'
const REASON_CLASS = 'text-[12px] leading-[1.45] text-[var(--arc-text-muted)]'

/** "12:04:31" — the moment Release opens, to the second. */
function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

/**
 * Re-renders at `until`, so a Release waiting on the 60 s clock opens on time
 * rather than at the next poll. Nothing ticks when there is nothing to wait for.
 */
function useOpensAt(until: number | null): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (until === null) return
    // A moment after `until` (or at once when it has passed while this row
    // was showing an older clock), so the comparison lands on the open side.
    const timer = window.setTimeout(
      () => {
        setNow(Date.now())
      },
      Math.max(0, until - Date.now()) + 250,
    )
    return () => {
      window.clearTimeout(timer)
    }
  }, [until])
  return now
}

export interface JobActionsProps {
  job: JobRow
  /** The type's policy; undefined while `GET /api/jobs/types` has not answered. */
  info: JobTypeInfo | undefined
  /** The summary's verdict on the worker: a dead one opens Release for every running job. */
  workerAlive: boolean
  onDetails: () => void
}

export function JobActions({ job, info, workerAlive, onDetails }: JobActionsProps) {
  const retry = useRetryJob()
  const cancel = useCancelJob()
  const runNow = useRunJobNow()
  const stop = useStopJob()
  const release = useReleaseJob()
  const [stopOpen, setStopOpen] = useState(false)
  const [releaseOpen, setReleaseOpen] = useState(false)
  const reasonId = useId()

  const opensAt = releaseOpensAt(job)
  const now = useOpensAt(job.status === 'running' && workerAlive ? opensAt : null)
  const releasable = isReleasable(job, workerAlive, now)
  const paused = info?.paused === true

  const busy =
    retry.isPending || cancel.isPending || runNow.isPending || stop.isPending || release.isPending
  const failure = [retry, cancel, runNow, stop, release].find((action) => action.isError)?.error

  let reason: string | null = null
  if (canRunNow(job) && paused) reason = typePausedReason(job.type)
  else if (canStop(job) && !releasable && opensAt !== null) {
    reason = `Stop asked; Release opens at ${clockTime(opensAt)}.`
  }

  return (
    <div className="flex min-w-[12rem] flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        {canRunNow(job) ? (
          <Button
            variant="chip"
            className={ACTION_CLASS}
            disabled={busy || paused}
            aria-describedby={paused ? reasonId : undefined}
            onClick={() => {
              runNow.mutate(job.id)
            }}
          >
            {runNow.isPending ? 'Running…' : 'Run now'}
          </Button>
        ) : null}
        {canCancel(job) ? (
          <Button
            variant="chip"
            className={ACTION_CLASS}
            disabled={busy}
            onClick={() => {
              cancel.mutate(job.id)
            }}
          >
            Cancel
          </Button>
        ) : null}
        {canStop(job) ? (
          <Button
            variant="danger"
            className={ACTION_CLASS}
            disabled={busy || info === undefined}
            onClick={() => {
              setStopOpen(true)
            }}
          >
            Stop
          </Button>
        ) : null}
        {canStop(job) && (releasable || opensAt !== null) ? (
          <Button
            variant="chip"
            className={ACTION_CLASS}
            disabled={busy || !releasable}
            aria-describedby={releasable ? undefined : reasonId}
            onClick={() => {
              setReleaseOpen(true)
            }}
          >
            Release
          </Button>
        ) : null}
        {canRetry(job) ? (
          <Button
            variant="chip"
            className={ACTION_CLASS}
            disabled={busy}
            onClick={() => {
              retry.mutate(job.id)
            }}
          >
            Retry
          </Button>
        ) : null}
        <Button variant="ghost" className={ACTION_CLASS} onClick={onDetails}>
          Details
        </Button>
      </div>
      {reason === null ? null : (
        <p id={reasonId} className={REASON_CLASS}>
          {reason}
        </p>
      )}
      {failure === undefined ? null : <InlineError message={adminErrorMessage(failure)} />}

      {info === undefined ? null : (
        <StopDialog
          open={stopOpen}
          job={job}
          info={info}
          pending={stop.isPending}
          onClose={() => {
            setStopOpen(false)
          }}
          onConfirm={() => {
            stop.mutate(job.id, {
              onSettled: () => {
                setStopOpen(false)
              },
            })
          }}
        />
      )}
      <ReleaseDialog
        open={releaseOpen}
        job={job}
        info={info}
        pending={release.isPending}
        onClose={() => {
          setReleaseOpen(false)
        }}
        onConfirm={(then) => {
          release.mutate(
            { id: job.id, then },
            {
              onSettled: () => {
                setReleaseOpen(false)
              },
            },
          )
        }}
      />
    </div>
  )
}

function StopDialog({
  open,
  job,
  info,
  pending,
  onClose,
  onConfirm,
}: {
  open: boolean
  job: JobRow
  info: JobTypeInfo
  pending: boolean
  onClose: () => void
  onConfirm: () => void
}) {
  const keepRef = useRef<HTMLButtonElement>(null)
  const never = info.stop === 'never'

  return (
    <Dialog
      open={open}
      onClose={onClose}
      initialFocus={keepRef}
      title={`Stop job #${String(job.id)}, ${info.label}?`}
    >
      {never ? (
        <div className="flex flex-col gap-3 text-[14px] leading-[1.55] text-[var(--arc-text)]">
          <p>{info.stop_reason}</p>
          <p className="text-[var(--arc-text-muted)]">
            Stop records the request without interrupting it. {RELEASE_LATER}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-3 text-[14px] leading-[1.55] text-[var(--arc-text)]">
          <p>The worker interrupts it within a few seconds, and it ends cancelled.</p>
          <p>
            <span className="text-[var(--arc-text-muted)]">What it leaves behind: </span>
            {info.stop_cleanup}
          </p>
        </div>
      )}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <button
          ref={keepRef}
          type="button"
          className={buttonClass('chip', ACTION_CLASS)}
          onClick={onClose}
        >
          Keep it running
        </button>
        <Button variant="danger" className={ACTION_CLASS} disabled={pending} onClick={onConfirm}>
          {pending ? 'Stopping…' : never ? 'Record the stop' : 'Stop it'}
        </Button>
      </div>
    </Dialog>
  )
}

function ReleaseDialog({
  open,
  job,
  info,
  pending,
  onClose,
  onConfirm,
}: {
  open: boolean
  job: JobRow
  info: JobTypeInfo | undefined
  pending: boolean
  onClose: () => void
  onConfirm: (then: ReleaseThen) => void
}) {
  return (
    <Dialog open={open} onClose={onClose} title={`Release job #${String(job.id)}?`}>
      {/* Its own component so its choices start fresh every time it opens. */}
      <ReleaseForm
        job={job}
        info={info}
        pending={pending}
        onClose={onClose}
        onConfirm={onConfirm}
      />
    </Dialog>
  )
}

function ReleaseForm({
  job,
  info,
  pending,
  onClose,
  onConfirm,
}: {
  job: JobRow
  info: JobTypeInfo | undefined
  pending: boolean
  onClose: () => void
  onConfirm: (then: ReleaseThen) => void
}) {
  // Cancel is the safe choice for a type that may still be mid-step outside
  // Arc (the server's `release_warning`); requeue is the useful one otherwise.
  const [then, setThen] = useState<ReleaseThen>(info?.stop === 'interrupt' ? 'requeue' : 'cancel')
  const [typed, setTyped] = useState('')
  const typedId = useId()
  const name = useId()
  const expected = String(job.id)
  const ready = typed.trim() === expected && !pending

  return (
    <form
      className="flex flex-col gap-4 text-[14px] leading-[1.55] text-[var(--arc-text)]"
      onSubmit={(event) => {
        event.preventDefault()
        if (ready) onConfirm(then)
      }}
    >
      <div className="flex flex-col gap-2 rounded-[12px] border-[0.5px] border-[var(--arc-warn)]/40 bg-[var(--arc-warn)]/10 p-3 text-[var(--arc-warn)]">
        {info?.release_warning == null ? null : <p>{info.release_warning}</p>}
        <p>{RELEASE_DUPLICATE_WARNING}</p>
      </div>
      <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1 text-[13px] text-[var(--arc-text-muted)]">
          What becomes of it
        </legend>
        {(
          [
            ['requeue', 'Put it back in the queue'],
            ['cancel', 'Cancel it'],
          ] as const
        ).map(([value, label]) => (
          <label key={value} className="flex min-h-11 cursor-pointer items-center gap-3">
            <input
              type="radio"
              name={name}
              value={value}
              checked={then === value}
              onChange={() => {
                setThen(value)
              }}
            />
            {label}
          </label>
        ))}
      </fieldset>
      <div className="flex flex-col gap-1">
        <label htmlFor={typedId} className="text-[13px] text-[var(--arc-text-muted)]">
          Type {expected} to confirm
        </label>
        <input
          id={typedId}
          className={cx(inputClass(), 'w-40')}
          inputMode="numeric"
          autoComplete="off"
          value={typed}
          onChange={(event) => {
            setTyped(event.target.value)
          }}
        />
        {typed !== '' && typed.trim() !== expected ? (
          <p className={FIELD_ERROR_CLASS}>That is not this job’s number.</p>
        ) : null}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="chip" className={ACTION_CLASS} onClick={onClose}>
          Keep it
        </Button>
        <Button type="submit" variant="danger" className={ACTION_CLASS} disabled={!ready}>
          {pending ? 'Releasing…' : 'Release'}
        </Button>
      </div>
    </form>
  )
}
