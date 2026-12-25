import { useEffect, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import {
  Artwork,
  Button,
  buttonClass,
  Chip,
  cx,
  EmptyState,
  FOCUS_RING,
  PlayGlyph,
  ProgressBar,
  Stagger,
  type ChipTone,
} from '@/components/ui'
import { useMe } from '@/lib/auth'
import { formatSize } from '@/lib/review'
import {
  KEPT_ELSEWHERE,
  tripPlace,
  useActiveTrips,
  useCancelTrip,
  useThisDevice,
  type Trip,
} from '@/lib/trips'
import { coverUrl } from '@/offline/cache'
import {
  COPY_NOTE,
  downloads,
  fetchingLine,
  fetchPercent,
  SCREEN_NOTE,
  watchedNote,
  type DownloadRecord,
} from '@/offline/downloads'
import { canDownloadInApp, estimate, persisted } from '@/offline/opfs'
import { useDownloads, useRemoveWatched } from '@/offline/useDownloads'

/**
 * The episodes kept on this device (spec FR-S9, §5 page table).
 *
 * Everything on this page comes from the device — the download records, the
 * posters, the browser's storage figures — so it renders in full with no
 * network, which is the point: it is the page an offline launch sends the
 * viewer to.
 *
 * **Deleting confirms in the page, never with `confirm()`.** A native dialog
 * in an installed web app on iOS looks like the browser rather than Arc, and
 * puts the destructive button where the thumb rests. The confirmation says
 * what is *not* lost: the progress, and the server's copy.
 *
 * The storage card is the browser's own numbers and whether it has promised to
 * keep them (*persistent*): without that, iOS may evict a download under
 * storage pressure, and "my episode vanished" is a failure with no visible
 * cause. Arc asks for persistence on the first download.
 *
 * **A trip's episodes are one group** (M19, FR-A12): "Trip · <show> · N
 * episodes · <total>", how many are on the device and how many are still on
 * their way, the rows as ever, and — while the trip is the account's active
 * one and the server can be reached — Cancel trip, confirmed in the page. A
 * trip copy the server has not yet heard arrived says so quietly on its row.
 * A trip started on another device (owner, 2026-10-30: a trip downloads only
 * to the device that started it) is listed apart, muted, under "Kept on
 * another device": nothing of it comes here, but it can still be cancelled.
 *
 * **Watched copies leave by themselves** (owner, 2026-10-08): the switch
 * "Remove episodes once watched" (on by default, per device) and a Keep
 * toggle per row that exempts one episode. A row whose completion the server
 * has accepted says "Watched · removing soon" until the next pass takes it;
 * a kept one says "Kept".
 */

const LEDE = 'Episodes kept inside Arc on this device. They play with no connection.'

const EMPTY_MESSAGE =
  'Nothing is downloaded to this device yet. Tap the download button beside an episode on a show page, or in the player.'

/** Nothing here, but the account's trips are kept on another device (owner, 2026-10-30). */
const EMPTY_ELSEWHERE_MESSAGE =
  'Nothing is downloaded to this device; the trips below are kept on another device.'

const UNSUPPORTED =
  'This browser can’t keep episodes inside Arc. They still stream whenever Arc is reachable.'

/** The notes at the bottom: each is something that has surprised somebody. */
const NOTES = [
  SCREEN_NOTE,
  'Removing Arc from your Home Screen deletes its downloads (iOS). Delete episodes here instead.',
  'A downloaded episode is your copy: it keeps playing here even after the server clears its own.',
  'Progress made offline is saved on this device and syncs to Arc and MyAnimeList when you reconnect.',
]

function percentOf(record: DownloadRecord): number {
  if (record.state === 'fetching') return fetchPercent(record) ?? 0
  if (record.state === 'preparing') {
    return Math.max(0, Math.min(100, Math.floor((record.serverProgress ?? 0) * 100)))
  }
  return record.total > 0 ? Math.min(100, Math.floor((record.bytes / record.total) * 100)) : 0
}

const STATE_LABEL: Record<DownloadRecord['state'], string> = {
  fetching: 'Fetching on the server',
  preparing: 'Preparing on the server',
  queued: 'Queued',
  downloading: 'Downloading',
  paused: 'Paused',
  downloaded: 'On this device',
  failed: 'Stopped',
}

/** Each state's chip colour; the words are `STATE_LABEL`'s, so no state is told by colour alone. */
const STATE_TONE: Record<DownloadRecord['state'], ChipTone> = {
  fetching: 'arriving',
  preparing: 'arriving',
  queued: 'arriving',
  downloading: 'arriving',
  paused: 'soon',
  downloaded: 'on-device',
  failed: 'failed',
}

/** The page title, in the redesign's display type (as on My List and Browse). */
const TITLE_CLASS =
  'font-display text-[clamp(30px,5vw,40px)] leading-[1.06] font-bold tracking-[-0.02em] text-text'

/** The quiet surface every block on this page sits on. */
const PANEL_CLASS = 'rounded-card border-[0.5px] border-hairline bg-surface'

/** A panel's heading: Sora, one step under a section's. */
const PANEL_HEADING = 'font-display text-[17px] leading-snug font-semibold text-text'

/** The in-page confirmation: raised above the panel it sits in. */
const CONFIRM_CLASS = 'rounded-[16px] border-[0.5px] border-hairline-strong bg-raised p-4'

/** A row's quiet controls, one size so a row reads as one strip. */
const ROW_BUTTON = { variant: 'secondary', size: 'sm' } as const

const REMOVE_WATCHED_HELP =
  'Once Arc has your watch of an episode, its copy leaves this device. Episodes you keep stay.'

function RemoveWatchedSwitch() {
  const on = useRemoveWatched()
  return (
    <label className={cx(PANEL_CLASS, 'flex cursor-pointer items-start gap-3.5 p-4 sm:px-5')}>
      <input
        type="checkbox"
        role="switch"
        checked={on}
        aria-describedby="remove-watched-help"
        className={cx('mt-0.5 h-5 w-5 shrink-0 accent-[var(--arc-accent)]', FOCUS_RING)}
        onChange={(event) => {
          downloads().setRemoveWatched(event.target.checked)
        }}
      />
      <span className="min-w-0">
        <span className="block text-[15px] font-semibold text-text">
          Remove episodes once watched
        </span>
        <span
          id="remove-watched-help"
          className="mt-0.5 block text-[13px] leading-[1.5] text-muted"
        >
          {REMOVE_WATCHED_HELP}
        </span>
      </span>
    </label>
  )
}

/** A remembered poster, as a blob URL; `null` until read, or when there is none. */
function useCover(userId: number, animeId: number): string | null {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    void coverUrl(userId, animeId).then((found) => {
      if (!cancelled) setUrl(found)
    })
    return () => {
      cancelled = true
    }
  }, [userId, animeId])
  return url
}

function DownloadRow({
  record,
  confirming,
  onConfirm,
  onCancel,
  grouped = false,
}: {
  record: DownloadRecord
  /** In a trip's group, whose heading already names the show: the episode leads. */
  grouped?: boolean
  confirming: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const manager = downloads()
  const removeWatched = useRemoveWatched()
  const note = watchedNote(record, removeWatched)
  const cover = useCover(record.userId, record.animeId)
  const { anime, episode } = record.snapshot
  const percent = percentOf(record)
  const done = record.state === 'downloaded'
  // A keep (FR-A17, M22): Arc is fetching the episode on the server first.
  const fetching = record.state === 'fetching'
  const preparing = record.state === 'preparing' || fetching
  const serverKnown = fetching
    ? fetchPercent(record) !== null
    : preparing && (record.serverProgress ?? null) !== null
  const running =
    record.state === 'downloading' || record.state === 'queued' || record.state === 'preparing'
  const [stopping, setStopping] = useState(false)
  /** A keep that ended on the server: only Download on the show page asks again. */
  const ended = record.state === 'failed' && record.reason === 'unkept'
  /** Nothing of it was ever downloaded here: no sizes to tell. */
  const keptOnly = record.serverFetch !== undefined
  const percentText = preparing && !serverKnown ? '' : ` · ${String(percent)}%`
  // The chip carries the state (and, until the copy is whole, how far along);
  // the line beside it the sizes and which copy this is.
  const facts = [
    preparing || keptOnly
      ? null
      : done
        ? formatSize(record.bytes)
        : `${formatSize(record.bytes)} of ${record.total > 0 ? formatSize(record.total) : '…'}`,
    preparing || keptOnly ? null : COPY_NOTE[record.variant],
    done && record.confirm === 'pending' ? 'telling Arc it arrived' : null,
  ]
    .filter((fact): fact is string => fact !== null)
    .join(' · ')
  const episodeLabel = `Episode ${String(episode.number)}${episode.title === null ? '' : ` · ${episode.title}`}`
  const name = `${anime.title.preferred} episode ${String(episode.number)}`
  const headline = grouped ? episodeLabel : anime.title.preferred

  return (
    <div className="flex flex-col gap-3 rounded-row px-3.5 py-3">
      {/*
        On a phone the buttons take a line of their own under the text, lined
        up with it (as the show page's rows do); from `sm` it is one row.
      */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 sm:flex-nowrap">
        <Artwork url={cover} shape="thumb" className="w-[46px] shrink-0" />
        <div className="min-w-0 flex-1 basis-[calc(100%-62px)] sm:basis-auto">
          <p className="truncate font-display text-[16px] font-semibold text-text">
            {done ? (
              <Link
                to={`/watch/${String(record.episodeId)}`}
                className={cx('rounded-thumb', FOCUS_RING)}
              >
                {headline}
              </Link>
            ) : (
              headline
            )}
          </p>
          {grouped ? null : (
            <p className="mt-0.5 truncate text-[13px] text-muted">{episodeLabel}</p>
          )}
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <Chip tone={STATE_TONE[record.state]}>
              {STATE_LABEL[record.state]}
              {done ? null : percentText}
            </Chip>
            {facts === '' ? null : (
              <span className="text-[13px] text-muted tabular-nums">{facts}</span>
            )}
          </div>
          {note === null ? null : <p className="mt-1 text-[13px] text-soft">{note}</p>}
          {fetching ? <p className="mt-1 text-[13px] text-muted">{fetchingLine(record)}</p> : null}
        </div>
        <div className="flex shrink-0 items-center gap-2 pl-[62px] sm:pl-0">
          {done ? (
            <Link
              to={`/watch/${String(record.episodeId)}`}
              aria-label={`Play ${name}`}
              className={buttonClass(ROW_BUTTON.variant, undefined, { size: ROW_BUTTON.size })}
            >
              <PlayGlyph />
              Play
            </Link>
          ) : fetching ? (
            <Button
              {...ROW_BUTTON}
              disabled={stopping}
              aria-label={`Stop waiting for ${name}`}
              onClick={() => {
                setStopping(true)
                void manager.stopWaiting(record.episodeId).finally(() => {
                  setStopping(false)
                })
              }}
            >
              Stop waiting
            </Button>
          ) : ended ? null : running ? (
            <Button
              {...ROW_BUTTON}
              aria-label={`Pause ${name}`}
              onClick={() => {
                manager.pause(record.episodeId)
              }}
            >
              Pause
            </Button>
          ) : (
            <Button
              {...ROW_BUTTON}
              aria-label={`${record.state === 'failed' ? 'Try again' : 'Resume'} ${name}`}
              onClick={() => {
                manager.resume(record.episodeId)
              }}
            >
              {record.state === 'failed' ? 'Try again' : 'Resume'}
            </Button>
          )}
          {removeWatched && !fetching && !ended ? (
            <Button
              {...ROW_BUTTON}
              pressed={record.keep === true}
              aria-label={`Keep ${name} after watching`}
              onClick={() => {
                manager.setKeep(record.episodeId, record.keep !== true)
              }}
            >
              Keep
            </Button>
          ) : null}
          {fetching ? null : (
            <Button
              variant="ghost"
              size="sm"
              aria-label={`Delete ${name}`}
              aria-expanded={confirming}
              onClick={confirming ? onCancel : onConfirm}
            >
              Delete
            </Button>
          )}
        </div>
      </div>

      {done ? null : (
        <ProgressBar
          value={preparing && !serverKnown ? null : percent / 100}
          label={
            fetching
              ? `Fetching ${name} on the server`
              : preparing
                ? `Preparing ${name} on the server`
                : `Downloading ${name}`
          }
          variant={running || fetching ? 'arriving' : 'default'}
          tone={record.state === 'failed' || record.state === 'paused' ? 'muted' : 'accent'}
          size="md"
          // On the device already: the bar is at its value on the first frame
          // and moves only when the copy does (spec §5 "Motion").
          grow={false}
        />
      )}
      {record.message === null || (fetching && record.reason === 'network') ? null : (
        <p className={cx('text-[13px]', record.state === 'failed' ? 'text-error' : 'text-muted')}>
          {record.message}
        </p>
      )}

      {confirming ? (
        <div role="group" aria-label={`Delete ${name} from this device?`} className={CONFIRM_CLASS}>
          <p className="text-[14px] font-medium text-text">
            {record.bytes > 0
              ? `Delete from this device? It frees ${formatSize(record.bytes)}.`
              : 'Delete from this device? Nothing of it has downloaded yet.'}
          </p>
          <p className="mt-1 text-[13px] leading-[1.5] text-muted">
            {record.tripId === undefined
              ? 'Your progress is kept, and Arc still has the episode if you want it again.'
              : 'Your progress is kept. While the trip lasts, Ask again on the show page fetches it once more.'}
          </p>
          <div className="mt-3.5 flex flex-wrap gap-2.5">
            <Button
              variant="danger"
              onClick={() => {
                void manager.remove(record.episodeId)
                onCancel()
              }}
            >
              Delete download
            </Button>
            <Button variant="secondary" size="md" onClick={onCancel}>
              Keep it
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function StorageCard({ used }: { used: number }) {
  const [space, setSpace] = useState<{ usage: number; quota: number } | null>(null)
  const [durable, setDurable] = useState<boolean | null>(null)

  useEffect(() => {
    let cancelled = false
    void estimate().then((found) => {
      if (!cancelled) setSpace(found)
    })
    void persisted().then((found) => {
      if (!cancelled) setDurable(found)
    })
    return () => {
      cancelled = true
    }
  }, [used])

  return (
    <div className={cx(PANEL_CLASS, 'p-5 sm:p-6')}>
      <h2 className={PANEL_HEADING}>Storage</h2>
      {space === null || space.quota <= 0 ? null : (
        // The browser's own figures, drawn: how much of its allowance Arc holds.
        <ProgressBar
          value={space.usage / space.quota}
          label="Storage Arc is using"
          valueText={`${formatSize(space.usage)} of ${formatSize(space.quota)}`}
          size="md"
          className="mt-3.5"
        />
      )}
      <p className="mt-3 text-[14px] leading-[1.55] text-soft tabular-nums">
        Downloads use {formatSize(used)}.
        {space === null
          ? null
          : ` Arc is using ${formatSize(space.usage)} of the ${formatSize(space.quota)} this browser allows it.`}
      </p>
      <p className="mt-2 text-[14px] leading-[1.55] text-muted">
        {durable === true
          ? 'Storage is persistent: the browser has promised not to clear these downloads when space runs low.'
          : durable === false
            ? 'Storage is not persistent yet: the browser may clear downloads when space runs low. Adding Arc to the Home Screen usually settles it.'
            : 'This browser does not say whether it will keep these downloads.'}
      </p>
    </div>
  )
}

/**
 * "Send report" (M20.4 E, owner 2026-10-30): the download manager's event
 * log on this device — what it decided about each copy, and why — goes to
 * the server for the operator to read. No names, no titles: states, sizes,
 * status codes and episode ids.
 */
function SendReport() {
  const [state, setState] = useState<
    { kind: 'idle' } | { kind: 'sending' } | { kind: 'sent'; count: number } | { kind: 'failed' }
  >({ kind: 'idle' })
  return (
    <div className={cx(PANEL_CLASS, 'p-5 sm:p-6')}>
      <h2 className={PANEL_HEADING}>Something went wrong?</h2>
      <p className="mt-2 text-[14px] leading-[1.55] text-muted">
        Arc keeps a short diary of what it did with the downloads on this device. Sending it lets
        the server’s owner see what happened. Only your account’s entries are sent.
      </p>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <Button
          {...ROW_BUTTON}
          disabled={state.kind === 'sending'}
          onClick={() => {
            setState({ kind: 'sending' })
            downloads()
              .sendReport()
              .then(
                (count) => {
                  setState({ kind: 'sent', count })
                },
                () => {
                  setState({ kind: 'failed' })
                },
              )
          }}
        >
          {state.kind === 'sending' ? 'Sending…' : 'Send report'}
        </Button>
        <span role="status" className="text-[13px] text-muted">
          {state.kind === 'sent'
            ? `Sent ${String(state.count)} ${state.count === 1 ? 'entry' : 'entries'}.`
            : state.kind === 'failed'
              ? 'Could not send it. Try again when Arc is reachable.'
              : null}
        </span>
      </div>
    </div>
  )
}

/** The bytes a record will be once whole: its total when known, else what is here. */
function sizeOf(record: DownloadRecord): number {
  return Math.max(record.total, record.bytes)
}

/** "3 on this device · 2 downloading · 1 waiting": the group's counts, nothing that is zero. */
function tripCounts(records: readonly DownloadRecord[]): string {
  const count = (states: DownloadRecord['state'][]) =>
    records.filter((record) => states.includes(record.state)).length
  const parts: [number, string][] = [
    [count(['downloaded']), 'on this device'],
    [count(['downloading', 'queued']), 'downloading'],
    [count(['preparing', 'fetching']), 'waiting for the server'],
    [count(['paused']), 'paused'],
    [count(['failed']), 'stopped'],
  ]
  return parts
    .filter(([n]) => n > 0)
    .map(([n, words]) => `${String(n)} ${words}`)
    .join(' · ')
}

/**
 * A stack of download rows. Rows on the page at its first paint are there at
 * once (they come from the device, spec §5 "Motion"); a row added later — a
 * new download — rises in.
 */
function RowList({ children }: { children: ReactNode }) {
  return (
    <Stagger appear={false} className="flex flex-col gap-0.5">
      {children}
    </Stagger>
  )
}

function TripGroup({
  tripId,
  records,
  trip,
  renderRow,
  elsewhere = false,
}: {
  tripId: number
  records: DownloadRecord[]
  /** Another device keeps this trip: shown muted, with nothing to fetch. */
  elsewhere?: boolean
  /**
   * The server's answer for this trip when it is one of the account's active
   * trips (it can be cancelled); undefined for an ended trip, or offline.
   */
  trip: Trip | undefined
  renderRow: (record: DownloadRecord) => ReactNode
}) {
  const cancel = useCancelTrip()
  const [confirming, setConfirming] = useState(false)
  const first = records[0]
  const active = trip !== undefined
  const show = first?.snapshot.anime.title.preferred ?? trip?.anime_title
  const animeId = first?.animeId ?? trip?.anime_id
  if (show === undefined || animeId === undefined) return null
  const total = records.reduce((sum, record) => sum + sizeOf(record), 0)
  // A trip with nothing on this device yet says how many episodes it took.
  const n = first === undefined ? (trip?.count ?? 0) : records.length
  const heading =
    first === undefined
      ? `Trip · ${show} · ${String(n)} episode${n === 1 ? '' : 's'}`
      : `Trip · ${show} · ${String(n)} episode${n === 1 ? '' : 's'} · ${formatSize(total)}`

  return (
    <section
      aria-label={`Trip · ${show}`}
      className={cx(PANEL_CLASS, 'p-1.5 sm:p-2', elsewhere && 'opacity-70')}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 pt-3 pb-1.5">
        <div className="min-w-0">
          <h2 className={cx(PANEL_HEADING, elsewhere && 'text-muted')}>{heading}</h2>
          <p className="mt-0.5 text-[13px] text-muted tabular-nums">
            {elsewhere
              ? KEPT_ELSEWHERE
              : first === undefined
                ? 'Nothing on this device yet'
                : tripCounts(records)}
          </p>
        </div>
        {active ? (
          <Button
            {...ROW_BUTTON}
            aria-expanded={confirming}
            onClick={() => {
              cancel.reset()
              setConfirming(!confirming)
            }}
          >
            Cancel trip
          </Button>
        ) : null}
      </div>
      {confirming && active ? (
        <div
          role="group"
          aria-label="Cancel this trip?"
          className={cx(CONFIRM_CLASS, 'mx-2 my-2 sm:mx-3.5')}
        >
          <p className="text-[14px] font-medium text-text">Cancel this trip?</p>
          <p className="mt-1 text-[13px] leading-[1.5] text-muted">
            Episodes already on this device stay. Arc stops fetching the rest.
          </p>
          <div className="mt-3.5 flex flex-wrap gap-2.5">
            <Button
              variant="danger"
              disabled={cancel.isPending}
              onClick={() => {
                cancel.mutate(
                  { tripId, animeId },
                  {
                    onSuccess: () => {
                      setConfirming(false)
                    },
                  },
                )
              }}
            >
              {cancel.isPending ? 'Cancelling…' : 'Cancel trip'}
            </Button>
            <Button
              variant="secondary"
              size="md"
              onClick={() => {
                setConfirming(false)
              }}
            >
              Keep the trip
            </Button>
          </div>
          {cancel.isError ? (
            <p role="alert" className="mt-2 text-[13px] text-error">
              Could not cancel the trip. Try again when Arc is reachable.
            </p>
          ) : null}
        </div>
      ) : null}
      <RowList>{records.map(renderRow)}</RowList>
    </section>
  )
}

export function Downloads() {
  const records = useDownloads()
  const { data: me } = useMe()
  const { data: active } = useActiveTrips(me !== undefined && me !== null)
  const here = useThisDevice()
  const [confirming, setConfirming] = useState<number | null>(null)
  const items = Object.values(records).sort((a, b) => {
    const show = a.snapshot.anime.title.preferred.localeCompare(b.snapshot.anime.title.preferred)
    return show !== 0 ? show : a.snapshot.episode.number - b.snapshot.episode.number
  })
  const used = items.reduce((sum, item) => sum + item.bytes, 0)
  const loose = items.filter((record) => record.tripId === undefined)
  const trips = new Map<number, DownloadRecord[]>()
  for (const record of items) {
    if (record.tripId === undefined) continue
    trips.set(record.tripId, [...(trips.get(record.tripId) ?? []), record])
  }
  // Every active trip is listed, one per show (owner, 2026-10-28) — one the
  // device has nothing of yet too, so it can be seen and cancelled here.
  for (const trip of active ?? []) if (!trips.has(trip.id)) trips.set(trip.id, [])
  const activeById = new Map((active ?? []).map((trip) => [trip.id, trip]))
  // The newest trip first: a larger id is a later trip. A trip another device
  // keeps is listed apart (owner, 2026-10-30).
  const isElsewhere = (tripId: number) => {
    const trip = activeById.get(tripId)
    return trip !== undefined && tripPlace(trip, here) === 'elsewhere'
  }
  const sorted = [...trips.entries()].sort(([a], [b]) => b - a)
  const groups = sorted.filter(([tripId]) => !isElsewhere(tripId))
  const elsewhere = sorted.filter(([tripId]) => isElsewhere(tripId))

  const renderRow = (record: DownloadRecord) => (
    <DownloadRow
      grouped={record.tripId !== undefined}
      key={record.episodeId}
      record={record}
      confirming={confirming === record.episodeId}
      onConfirm={() => {
        setConfirming(record.episodeId)
      }}
      onCancel={() => {
        setConfirming(null)
      }}
    />
  )

  return (
    <section>
      <h1 className={TITLE_CLASS}>Downloads</h1>
      <p className="mt-3 max-w-[66ch] text-[15px] leading-[1.6] text-soft">{LEDE}</p>

      <div className="mt-8 flex max-w-[1080px] flex-col gap-6">
        {items.length === 0 ? null : <RemoveWatchedSwitch />}
        {groups.map(([tripId, group]) => (
          <TripGroup
            key={tripId}
            tripId={tripId}
            records={group}
            trip={activeById.get(tripId)}
            renderRow={renderRow}
          />
        ))}
        {items.length === 0 && groups.length === 0 ? (
          <EmptyState
            message={
              !canDownloadInApp()
                ? UNSUPPORTED
                : elsewhere.length > 0
                  ? EMPTY_ELSEWHERE_MESSAGE
                  : EMPTY_MESSAGE
            }
            action={
              <Link to="/" className={buttonClass('secondary')}>
                Go to Watch Now
              </Link>
            }
          />
        ) : loose.length === 0 ? null : (
          <div className={cx(PANEL_CLASS, 'p-1.5 sm:p-2')}>
            <RowList>{loose.map(renderRow)}</RowList>
          </div>
        )}

        {elsewhere.length === 0 ? null : (
          <section aria-labelledby="kept-elsewhere" className="flex flex-col gap-3">
            <h2
              id="kept-elsewhere"
              className="text-[12px] font-semibold tracking-[0.1em] text-muted uppercase"
            >
              {KEPT_ELSEWHERE}
            </h2>
            {elsewhere.map(([tripId, group]) => (
              <TripGroup
                key={tripId}
                tripId={tripId}
                records={group}
                trip={activeById.get(tripId)}
                renderRow={renderRow}
                elsewhere
              />
            ))}
          </section>
        )}
        <StorageCard used={used} />
        {canDownloadInApp() && me !== undefined && me !== null ? <SendReport /> : null}

        <ul className="flex list-disc flex-col gap-1.5 pl-5 text-[13px] leading-[1.5] text-muted marker:text-hairline-strong">
          {NOTES.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      </div>
    </section>
  )
}
