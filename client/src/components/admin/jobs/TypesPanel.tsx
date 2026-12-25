/**
 * Pausing a job type (FR-D6 item 6), and the chip that keeps a pause from
 * being forgotten.
 *
 * Every type is listed in the server's groups with what is waiting and
 * running. A pausable type has a Pause toggle that asks first, with the
 * server's own `pause_warning` — what stops happening while it is held — and
 * the reminder that running jobs finish; Resume needs no confirmation. A type
 * that may not be paused says why, in the server's `pause_refusal`, instead
 * of offering a button.
 */

import { useRef, useState } from 'react'
import { InlineError, panelClass } from '@/components/admin/ui'
import { Dialog } from '@/components/admin/jobs/Dialog'
import { Button, buttonClass, Chip } from '@/components/ui'
import {
  adminErrorMessage,
  formatRelativeTime,
  groupJobTypes,
  useSetTypePaused,
  type JobTypeInfo,
} from '@/lib/admin'

const ACTION_CLASS = 'h-11 px-4 text-[13px]'

/**
 * "Paused: Poll qBittorrent, Recompute wants" — from the summary's
 * `paused_types`, named by the type table's labels where it has them.
 * Nothing at all when no type is paused.
 */
export function PausedTypesChip({
  paused,
  types,
}: {
  paused: readonly string[]
  types: Map<string, JobTypeInfo>
}) {
  if (paused.length === 0) return null
  const names = paused.map((type) => types.get(type)?.label ?? type).join(', ')
  return (
    <Chip tone="airing" size="md" className="max-w-full">
      <span className="truncate">Paused: {names}</span>
    </Chip>
  )
}

function TypeRow({ info }: { info: JobTypeInfo }) {
  const toggle = useSetTypePaused()
  const [confirming, setConfirming] = useState(false)
  const keepRef = useRef<HTMLButtonElement>(null)

  return (
    <li className="flex flex-col gap-2 border-t-[0.5px] border-[var(--arc-border)] py-3 first:border-t-0 sm:flex-row sm:items-start sm:justify-between">
      <div className="min-w-0">
        <p className="text-[14px] text-[var(--arc-text)]">
          {info.label}{' '}
          <span className="font-mono text-[12px] text-[var(--arc-text-muted)]">{info.type}</span>
        </p>
        <p className="mt-0.5 text-[12px] text-[var(--arc-text-muted)] tabular-nums">
          {String(info.pending)} waiting · {String(info.running)} running
          {info.paused && info.paused_at !== null
            ? ` · paused ${formatRelativeTime(info.paused_at)}`
            : ''}
        </p>
        {info.pausable ? null : (
          <p className="mt-1 max-w-[60ch] text-[12px] leading-[1.45] text-[var(--arc-text-muted)]">
            {info.pause_refusal}
          </p>
        )}
        {toggle.isError ? (
          <InlineError className="mt-1" message={adminErrorMessage(toggle.error)} />
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {info.paused ? <Chip tone="airing">Paused</Chip> : null}
        {!info.pausable && !info.paused ? null : info.paused ? (
          <Button
            variant="chip"
            className={ACTION_CLASS}
            pressed
            disabled={toggle.isPending}
            aria-label={`Resume ${info.label}`}
            onClick={() => {
              toggle.mutate({ type: info.type, paused: false })
            }}
          >
            {toggle.isPending ? 'Resuming…' : 'Resume'}
          </Button>
        ) : (
          <Button
            variant="chip"
            className={ACTION_CLASS}
            pressed={false}
            disabled={toggle.isPending}
            aria-label={`Pause ${info.label}`}
            onClick={() => {
              setConfirming(true)
            }}
          >
            {toggle.isPending ? 'Pausing…' : 'Pause'}
          </Button>
        )}
      </div>

      <Dialog
        open={confirming}
        initialFocus={keepRef}
        onClose={() => {
          setConfirming(false)
        }}
        title={`Pause ${info.label}?`}
      >
        <div className="flex flex-col gap-3 text-[14px] leading-[1.55] text-[var(--arc-text)]">
          {info.pause_warning === null ? null : (
            <p>
              <span className="text-[var(--arc-text-muted)]">While it is paused: </span>
              {info.pause_warning}.
            </p>
          )}
          <p className="text-[var(--arc-text-muted)]">
            No new {info.type} job starts until you resume it; one already running finishes. The
            pause survives a restart.
          </p>
        </div>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <button
            ref={keepRef}
            type="button"
            className={buttonClass('chip', ACTION_CLASS)}
            onClick={() => {
              setConfirming(false)
            }}
          >
            Keep it running
          </button>
          <Button
            variant="danger"
            className={ACTION_CLASS}
            disabled={toggle.isPending}
            onClick={() => {
              toggle.mutate(
                { type: info.type, paused: true },
                {
                  onSettled: () => {
                    setConfirming(false)
                  },
                },
              )
            }}
          >
            Pause it
          </Button>
        </div>
      </Dialog>
    </li>
  )
}

export function TypesPanel({ types }: { types: readonly JobTypeInfo[] }) {
  return (
    <div className="mt-4 flex flex-col gap-4">
      {groupJobTypes(types).map(([group, members]) => (
        <section key={group} className={panelClass} aria-label={group}>
          <h4 className="text-[12px] font-semibold tracking-[0.08em] text-[var(--arc-text-muted)] uppercase">
            {group}
          </h4>
          <ul className="mt-1">
            {members.map((info) => (
              <TypeRow key={info.type} info={info} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}
