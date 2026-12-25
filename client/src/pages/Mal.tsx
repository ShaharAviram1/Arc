import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ErrorState } from '@/components/ErrorState'
import {
  Button,
  buttonClass,
  chipToneClass,
  cx,
  EmptyState,
  Eyebrow,
  FIELD_ERROR_CLASS,
  FOCUS_RING,
  inputClass,
  Skeleton,
  type ChipTone,
} from '@/components/ui'
import {
  formatMalDate,
  formatMalValue,
  MAL_CAUSE_LABELS,
  MAL_FIELD_LABELS,
  MAL_WRITE_STATUS_LABELS,
  malErrorMessage,
  malLinkErrorMessage,
  useMalImport,
  useMalLog,
  useMalPush,
  useMalStatus,
  useRevertMalWrite,
  useStartMalLink,
  useUnlinkMal,
  type MalStatus,
  type MalWrite,
  type MalWriteStatus,
} from '@/lib/mal'

/** What Arc does with a MAL account, said once, before anyone authorises it. */
const LINK_EXPLANATION =
  'Linking reads your MyAnimeList list once as the baseline — status, progress and score — and ' +
  're-reads it every few hours so changes you make on MAL show up here. Arc writes back only ' +
  'changes you make in Arc: finishing an episode, changing a status, setting a score. Every ' +
  'write is listed below with the value it replaced, and you can put any of them back.'

const NOT_CONFIGURED =
  'This server has no MyAnimeList client id set, so there is nothing to connect to. An ' +
  'administrator needs to add one before this page can do anything.'

const NEEDS_RELINK =
  'MyAnimeList has stopped accepting Arc’s token. Nothing is being read or written until you ' +
  'authorise Arc again.'

const LINKED_MESSAGE = 'MyAnimeList connected.'

const EMPTY_LOG = 'Nothing written to MyAnimeList yet.'

/** The glass pill every control on this page wears. */
const glassButtonClass = buttonClass('secondary', undefined, { size: 'md' })

/** The one teal action: connecting the account. */
const connectButtonClass = buttonClass('primary')

/** The page title, in the redesign's display type (as on My List and Browse). */
const TITLE_CLASS =
  'font-display text-[clamp(30px,5vw,40px)] leading-[1.06] font-bold tracking-[-0.02em] text-text'

/** The quiet surface the account panel and the log sit on. */
const PANEL_CLASS = 'rounded-card border-[0.5px] border-hairline bg-surface'

/**
 * A write's state as a state chip (M22): its words are
 * `MAL_WRITE_STATUS_LABELS`, so no state is told by colour alone. A skipped
 * write is the FR-M4 rule working, not a failure, so it reads as quiet.
 */
const WRITE_STATUS_TONE: Record<MalWriteStatus, ChipTone> = {
  ok: 'ready',
  pending: 'airing',
  failed: 'failed',
  skipped: 'soon',
}

/** The three sets of rows the log offers; `all` sends no `status` filter. */
const LOG_FILTERS = ['all', 'failed', 'pending'] as const
type LogFilter = (typeof LOG_FILTERS)[number]

const LOG_FILTER_LABELS: Record<LogFilter, string> = {
  all: 'All writes',
  failed: 'Failed only',
  pending: 'Pending only',
}

function isLogFilter(value: string): value is LogFilter {
  return (LOG_FILTERS as readonly string[]).includes(value)
}

/** What the redirect back from MAL is telling the person, once. */
interface Notice {
  kind: 'ok' | 'error'
  text: string
}

function noticeFrom(params: URLSearchParams): Notice | null {
  const errorCode = params.get('error')
  if (errorCode !== null) return { kind: 'error', text: malLinkErrorMessage(errorCode) }
  return params.get('linked') === null ? null : { kind: 'ok', text: LINKED_MESSAGE }
}

/**
 * The outcome of the round trip to MAL, read out of `?linked=1` / `?error=…`
 * and then wiped from the URL — a reload or a shared link must not replay a
 * message about something that happened minutes ago.
 *
 * The message is captured at mount rather than derived on every render,
 * because the effect below immediately takes the parameters it was read from
 * away; the effect's only job is the URL, which is the external state here.
 */
function useLinkOutcome(): Notice | null {
  const [searchParams, setSearchParams] = useSearchParams()
  const [notice] = useState<Notice | null>(() => noticeFrom(searchParams))

  useEffect(() => {
    if (!searchParams.has('linked') && !searchParams.has('error')) return

    const next = new URLSearchParams(searchParams)
    next.delete('linked')
    next.delete('error')
    // `replace` so the back button does not walk into the consumed callback.
    setSearchParams(next, { replace: true })
  }, [searchParams, setSearchParams])

  return notice
}

function NoticeBanner({ notice }: { notice: Notice }) {
  const isError = notice.kind === 'error'
  return (
    <p
      role={isError ? 'alert' : 'status'}
      className={cx(
        'mt-6 flex items-start gap-3 rounded-card border-[0.5px] bg-surface px-4 py-3.5 text-[14px] text-text',
        isError
          ? 'border-[color-mix(in_srgb,var(--arc-error)_28%,transparent)]'
          : 'border-[rgba(47,214,195,0.32)]',
      )}
    >
      <span
        aria-hidden
        className={cx('mt-[5px] h-2 w-2 shrink-0 rounded-full', isError ? 'bg-error' : 'bg-accent')}
      />
      {notice.text}
    </p>
  )
}

/** The one control that starts the OAuth round trip; reused by "Reconnect". */
function ConnectButton({ label, className }: { label: string; className: string }) {
  const startLink = useStartMalLink()

  return (
    <>
      <button
        type="button"
        className={className}
        disabled={startLink.isPending}
        onClick={() => {
          startLink.mutate()
        }}
      >
        {startLink.isPending ? 'Opening MyAnimeList…' : label}
      </button>
      {startLink.isError ? (
        <p role="alert" className={`mt-3 ${FIELD_ERROR_CLASS}`}>
          {malErrorMessage(startLink.error)}
        </p>
      ) : null}
    </>
  )
}

function NotLinked() {
  return (
    <div className={cx(PANEL_CLASS, 'mt-8 p-5 sm:p-7')}>
      <p className="max-w-[66ch] text-[15px] leading-[1.65] text-soft">{LINK_EXPLANATION}</p>
      <div className="mt-6">
        <ConnectButton label="Connect MyAnimeList" className={connectButtonClass} />
      </div>
    </div>
  )
}

/**
 * Disconnecting throws away tokens and stops every future write, so it asks
 * first — inline rather than through `window.confirm`, which blocks the tab
 * and cannot be styled or read by the tests.
 */
function DisconnectControl() {
  const [confirming, setConfirming] = useState(false)
  const unlink = useUnlinkMal()

  if (!confirming) {
    return (
      <button
        type="button"
        className={glassButtonClass}
        onClick={() => {
          setConfirming(true)
        }}
      >
        Disconnect
      </button>
    )
  }

  return (
    <span className="flex flex-wrap items-center gap-2.5">
      <span className="text-[14px] font-medium text-text">Really disconnect?</span>
      <Button
        variant="danger"
        disabled={unlink.isPending}
        onClick={() => {
          unlink.mutate()
        }}
      >
        Yes
      </Button>
      <button
        type="button"
        className={glassButtonClass}
        disabled={unlink.isPending}
        onClick={() => {
          setConfirming(false)
        }}
      >
        No
      </button>
      {unlink.isError ? (
        <span role="alert" className={FIELD_ERROR_CLASS}>
          {malErrorMessage(unlink.error)}
        </span>
      ) : null}
    </span>
  )
}

/**
 * How many *fields* are queued, not how many shows: one show whose status,
 * score and progress all moved is three pending writes, and saying "writes"
 * is what stops the number reading as a show count.
 */
function pendingLabel(count: number): string {
  return count === 1 ? 'Push 1 pending write' : `Push ${String(count)} pending writes`
}

/**
 * The linked account and the three things that can be done to it. Import and
 * push both answer 202 and hand the work to a job, so the buttons report
 * "asked for" rather than "done" and the numbers correct themselves on the
 * next status refetch.
 */
function LinkedPanel({ status }: { status: MalStatus }) {
  const runImport = useMalImport()
  const push = useMalPush()

  return (
    <div className={cx(PANEL_CLASS, 'mt-8 p-5 sm:p-7')}>
      {status.needs_relink ? (
        <div
          role="alert"
          className="mb-6 rounded-[16px] border-[0.5px] border-[rgba(245,196,81,0.38)] bg-amber-wash p-4"
        >
          <p className="text-[14px] leading-[1.55] text-amber">{NEEDS_RELINK}</p>
          <div className="mt-3">
            <ConnectButton label="Reconnect" className={glassButtonClass} />
          </div>
        </div>
      ) : null}

      <Eyebrow>Connection</Eyebrow>
      <p className="mt-2 text-[16px] text-soft">
        Connected as{' '}
        <span className="font-display text-[18px] font-semibold text-text">
          {status.mal_username ?? 'your MyAnimeList account'}
        </span>
      </p>

      <div className="mt-5 flex flex-wrap items-center gap-3 border-t-[0.5px] border-hairline pt-5">
        <span className="mr-auto text-[14px] text-muted tabular-nums">
          Last import: {formatMalDate(status.last_import_at)}
        </span>
        <button
          type="button"
          className={glassButtonClass}
          disabled={runImport.isPending}
          onClick={() => {
            runImport.mutate()
          }}
        >
          {runImport.isPending ? 'Starting…' : 'Import now'}
        </button>
        {status.pending_writes > 0 ? (
          <button
            type="button"
            className={glassButtonClass}
            disabled={push.isPending}
            onClick={() => {
              push.mutate()
            }}
          >
            {pendingLabel(status.pending_writes)}
          </button>
        ) : null}
        <DisconnectControl />
      </div>

      {status.failed_writes > 0 ? (
        <p className="mt-4 text-[14px] text-error">
          {status.failed_writes === 1
            ? '1 write failed and was not applied.'
            : `${String(status.failed_writes)} writes failed and were not applied.`}
        </p>
      ) : null}

      {runImport.isError ? (
        <p role="alert" className={`mt-4 ${FIELD_ERROR_CLASS}`}>
          {malErrorMessage(runImport.error)}
        </p>
      ) : null}
      {push.isError ? (
        <p role="alert" className={`mt-4 ${FIELD_ERROR_CLASS}`}>
          {malErrorMessage(push.error)}
        </p>
      ) : null}
    </div>
  )
}

/**
 * Put a write's previous value back (FR-M5). Only offered while the server
 * still says the row is revertible; the button goes quiet while the request is
 * in flight, since a second click would queue a second revert.
 */
function RevertButton({ write }: { write: MalWrite }) {
  const revert = useRevertMalWrite()

  return (
    <>
      {/* Small, reversible, and never the loudest thing in a row. */}
      <Button
        variant="secondary"
        size="sm"
        disabled={revert.isPending}
        onClick={() => {
          revert.mutate(write.id)
        }}
      >
        Revert
      </Button>
      {revert.isError ? (
        <span role="alert" className={`mt-1.5 block ${FIELD_ERROR_CLASS}`}>
          {malErrorMessage(revert.error)}
        </span>
      ) : null}
    </>
  )
}

function WriteRow({ write }: { write: MalWrite }) {
  const title = write.anime?.title.preferred ?? 'Unknown show'
  const note = write.error === null || write.error === '' ? null : write.error
  // A skipped row's sentence says why nothing was sent ("automatic progress
  // never lowers MAL") — an explanation, not a complaint, so it is muted.
  // A skipped row's note is an explanation and a pending row's note is the
  // last attempt's error while it is still being retried; only a final
  // failure reads as an error.
  const noteClass = write.status === 'failed' ? 'text-error' : 'text-muted'

  return (
    <tr className="border-t-[0.5px] border-hairline align-top">
      <td className="px-4 py-3.5 whitespace-nowrap text-muted tabular-nums">
        {formatMalDate(write.created_at)}
      </td>
      <td className="px-4 py-3.5 font-medium text-text">
        {write.anime === null ? (
          <span className="font-normal text-muted">{title}</span>
        ) : (
          <Link
            to={`/anime/${String(write.anime.id)}`}
            className={cx('rounded-thumb hover:underline', FOCUS_RING)}
          >
            {title}
          </Link>
        )}
      </td>
      <td className="px-4 py-3.5 text-muted">{MAL_FIELD_LABELS[write.field]}</td>
      <td className="px-4 py-3.5 whitespace-nowrap text-text tabular-nums">
        {formatMalValue(write.field, write.old_value)} →{' '}
        {formatMalValue(write.field, write.new_value)}
      </td>
      <td className="px-4 py-3.5 text-muted">{MAL_CAUSE_LABELS[write.cause]}</td>
      <td className="px-4 py-3">
        {/* The chip's classes on a plain span, so the note rides on it as a tooltip. */}
        <span title={note ?? undefined} className={chipToneClass(WRITE_STATUS_TONE[write.status])}>
          {MAL_WRITE_STATUS_LABELS[write.status]}
        </span>
        {note === null ? null : (
          <span className={cx('mt-1.5 block max-w-[32ch] text-[13px] leading-[1.45]', noteClass)}>
            {note}
          </span>
        )}
      </td>
      <td className="px-4 py-2.5 text-right">
        {write.revertible ? <RevertButton write={write} /> : null}
      </td>
    </tr>
  )
}

function WriteLog() {
  const [filter, setFilter] = useState<LogFilter>('all')
  const { data, isPending, isError, error } = useMalLog({
    status: filter === 'all' ? undefined : filter,
  })

  return (
    <section className="mt-14">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h2 className="font-display text-[22px] leading-tight font-semibold tracking-[-0.01em] text-text">
          Write log
        </h2>
        <select
          aria-label="Filter writes"
          value={filter}
          onChange={(event) => {
            const next = event.target.value
            if (isLogFilter(next)) setFilter(next)
          }}
          className={inputClass()}
        >
          {LOG_FILTERS.map((value) => (
            <option key={value} value={value}>
              {LOG_FILTER_LABELS[value]}
            </option>
          ))}
        </select>
      </div>

      {isPending ? (
        <Skeleton shape="row" count={3} className="mt-5" label={null} />
      ) : isError ? (
        <p role="alert" className={`mt-5 ${FIELD_ERROR_CLASS}`}>
          {malErrorMessage(error)}
        </p>
      ) : data.length === 0 ? (
        <EmptyState className="mt-5" message={EMPTY_LOG} />
      ) : (
        <div className={cx(PANEL_CLASS, 'mt-5 overflow-x-auto')}>
          <table className="w-full min-w-[48rem] text-left text-[14px]">
            <thead className="text-[12px] font-semibold tracking-[0.1em] text-muted uppercase">
              <tr>
                <th scope="col" className="px-4 pt-4 pb-3 font-semibold">
                  When
                </th>
                <th scope="col" className="px-4 pt-4 pb-3 font-semibold">
                  Show
                </th>
                <th scope="col" className="px-4 pt-4 pb-3 font-semibold">
                  Field
                </th>
                <th scope="col" className="px-4 pt-4 pb-3 font-semibold">
                  Change
                </th>
                <th scope="col" className="px-4 pt-4 pb-3 font-semibold">
                  Cause
                </th>
                <th scope="col" className="px-4 pt-4 pb-3 font-semibold">
                  Status
                </th>
                <th scope="col" className="px-4 pt-4 pb-3 text-right font-semibold">
                  Revert
                </th>
              </tr>
            </thead>
            <tbody>
              {data.map((write) => (
                <WriteRow key={write.id} write={write} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

/**
 * MAL link / sync log (spec §4.7, §5, roadmap M9). One page for the whole
 * integration: whether it is connected, what it has written, and how to undo
 * any of it.
 */
export function Mal() {
  const notice = useLinkOutcome()
  const { data: status, isPending, isError, isFetching, error, refetch } = useMalStatus()

  return (
    <section className="mx-auto max-w-5xl">
      <h1 className={TITLE_CLASS}>MyAnimeList</h1>

      {notice === null ? null : <NoticeBanner notice={notice} />}

      {isPending ? (
        <Skeleton shape="row" count={2} className="mt-8 max-w-3xl" />
      ) : isError ? (
        <ErrorState
          className="mt-8"
          message={malErrorMessage(error)}
          pending={isFetching}
          onRetry={() => {
            void refetch()
          }}
        />
      ) : !status.configured ? (
        <EmptyState className="mt-8 max-w-[66ch]" message={NOT_CONFIGURED} />
      ) : (
        <>
          {status.linked ? <LinkedPanel status={status} /> : <NotLinked />}
          <WriteLog />
        </>
      )}
    </section>
  )
}
