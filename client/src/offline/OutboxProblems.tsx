/**
 * The outbox's rows in Watch Now's failure banner (FR-S8 inside FR-W6).
 *
 * Four kinds of row, and none of them is silent about losing anything:
 *
 * - a record the server **rejected**: what it was, when, and the server's
 *   reason, with a dismiss that deletes the record — the only way a rejected
 *   record ever leaves the device;
 * - records made under **another account** on this device: a count and no
 *   button, because they are not this viewer's to delete; they go up when
 *   their owner signs in again;
 * - records still **failing to send** after a while (ten minutes and three
 *   attempts): how many, and the last error — never deleted automatically;
 * - the queue living **in memory only** (no IndexedDB, e.g. a private
 *   window) while something is waiting: a warning that a reload loses it.
 */

import { Chip, IconButton } from '@/components/ui'
import { formatClock } from '@/lib/playback'
import type { OutboxRecord } from '@/offline/outbox'
import type { OutboxProblems } from '@/offline/useOutbox'

/**
 * A row of the banner (M22): the state as a chip with its words, then the
 * sentence; hairline-separated like every grouped list in the redesign.
 */
const ROW =
  'flex flex-wrap items-start gap-x-3 gap-y-1.5 border-t-[0.5px] border-hairline px-3.5 py-3 text-[14px] leading-[1.5] first:border-t-0 sm:flex-nowrap'

/** The sentence beside the chip: takes the rest of the row, wraps under it on a phone. */
const TEXT = 'min-w-0 flex-1 basis-[calc(100%-4rem)] pt-[3px] text-muted sm:basis-auto'

export const OUTBOX_LABEL = 'Offline progress'

function what(record: OutboxRecord): string {
  if (record.kind === 'completion') return 'Watched to the end'
  if (record.kind === 'unmark') return 'Marked unwatched'
  return `Stopped at ${formatClock(record.position_s ?? 0)}`
}

function when(record: OutboxRecord): string {
  const at = new Date(record.at)
  return Number.isNaN(at.getTime())
    ? ''
    : ` on ${at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`
}

export function OutboxProblemRows({ problems }: { problems: OutboxProblems }) {
  return (
    <>
      {problems.problems.map((record) => {
        const subject = `${what(record)}${when(record)}`
        return (
          <li key={record.id} className={ROW}>
            <Chip tone="failed">Not synced</Chip>
            <span className={TEXT}>
              <span className="text-text">{subject}</span>
              {' — '}
              {record.problem}
            </span>
            {/* 44px under a finger; the negative margin keeps the row its own height. */}
            <IconButton
              variant="ghost"
              label={`Dismiss ${OUTBOX_LABEL}: ${subject}`}
              icon={<span className="text-[14px] leading-none">✕</span>}
              className="-my-2 -mr-2 ml-auto"
              onClick={() => {
                problems.dismiss(record)
              }}
            />
          </li>
        )
      })}
      {problems.stuck.count > 0 ? (
        <li className={ROW}>
          <Chip tone="airing">{OUTBOX_LABEL}</Chip>
          <span className={TEXT}>
            <span className="text-text">
              {problems.stuck.count === 1
                ? '1 offline record not yet synced'
                : `${String(problems.stuck.count)} offline records not yet synced`}
            </span>
            {problems.stuck.lastError !== null ? ` — ${problems.stuck.lastError}` : null}. Kept on
            this device; Arc keeps trying.
          </span>
        </li>
      ) : null}
      {problems.foreign > 0 ? (
        <li className={ROW}>
          <Chip tone="soon">{OUTBOX_LABEL}</Chip>
          <span className={TEXT}>
            {problems.foreign === 1
              ? '1 record from another account on this device is waiting for it to sign in.'
              : `${String(problems.foreign)} records from another account on this device are waiting for it to sign in.`}
          </span>
        </li>
      ) : null}
      {!problems.persistent && problems.waiting > 0 ? (
        <li className={ROW}>
          <Chip tone="airing">{OUTBOX_LABEL}</Chip>
          <span className={TEXT}>
            This browser is not storing data, so progress saved while offline is lost if this page
            reloads before the connection is back.
          </span>
        </li>
      ) : null}
    </>
  )
}
