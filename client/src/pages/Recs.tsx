import { useState } from 'react'
import { Link } from 'react-router-dom'
import { ErrorState } from '@/components/ErrorState'
import { ListStatusControl } from '@/components/ListStatusControl'
import { SourceBadge } from '@/components/SourceBadge'
import {
  Artwork,
  Button,
  Chip,
  cx,
  EmptyState,
  FIELD_ERROR_CLASS,
  FOCUS_RING,
  inputClass,
  LABEL_CLASS,
  rowClass,
  Stagger,
} from '@/components/ui'
import { summaryLine } from '@/lib/anime'
import { useMe } from '@/lib/auth'
import { useEntrance } from '@/lib/entrance'
import {
  chainLabel,
  continuationsOf,
  formatRelativeTime,
  MAX_PROMPT_LENGTH,
  NOT_CONFIGURED_MESSAGE,
  promptLabel,
  recsErrorMessage,
  runSummary,
  useRecs,
  useRunRecs,
  type RecContinuation,
  type RecPick,
  type RecRun,
} from '@/lib/recs'

/** What this page does with a list and an API key, said before anyone runs it. */
const EXPLANATION =
  'Arc sends a language model a summary of your list — what you rated highly, what you finished recently, ' +
  'what you dropped — along with a pool of shows you have not seen, and asks for three to five ' +
  'picks with a short case for each. Nothing on your list is recommended back to you except ' +
  'things you had already planned. Every run is kept, so this page is instant when you come back.'

const EMPTY_STATE =
  'No picks yet. Describe a mood if you have one, or ask for nothing in particular — the model gets ' +
  'the same list either way.'

const PLACEHOLDER = 'something short and funny · like Mushishi'

const CONTINUATIONS_INTRO =
  'Sequels, movies and spin-offs of shows on your list that you have not added yet.'

/** A run takes ten to thirty seconds, so the button has to say it is working. */
const RUNNING_LABEL = 'Finding picks…'

const textareaClass = inputClass('mt-2 h-auto w-full resize-y py-2.5 leading-relaxed')

/** The page title, in the redesign's display type. */
const TITLE_CLASS =
  'font-display text-[clamp(30px,5vw,40px)] leading-[1.06] font-bold tracking-[-0.02em] text-text'

/** A section heading under the title (the rails' Sora 22px). */
const SECTION_CLASS =
  'font-display text-[22px] leading-tight font-semibold tracking-[-0.01em] text-text'

/** The quiet surface a pick and the mood form sit on. */
const PANEL_CLASS = 'rounded-card border-[0.5px] border-hairline bg-surface'

/** How many pick-shaped placeholders the first load shows. */
const SKELETON_PICKS = 4

/** The same ring `RequireAuth` spins, in the ink of the white pill it sits on. */
function Spinner() {
  return (
    <span
      aria-hidden
      className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-on-accent/30 border-t-on-accent"
    />
  )
}

function remainingLabel(remaining: number, limit: number): string {
  return `${String(remaining)} of ${String(limit)} left today`
}

/**
 * One pick: the show, and the argued case for it (FR-R3). The case is the
 * point of the card, so it gets body type rather than the muted caption the
 * secondary line uses, and the status select is right there — adding a pick to
 * "plan to watch" is meant to be one click (FR-R4).
 */
function PickCard({ pick }: { pick: RecPick }) {
  const { anime } = pick
  const secondary = summaryLine(anime)
  const href = `/anime/${String(anime.id)}`

  return (
    <article className={cx(PANEL_CLASS, 'flex h-full gap-4 p-4 sm:gap-5 sm:p-5')}>
      <Link
        to={href}
        className={cx(
          'lift block w-[104px] shrink-0 self-start rounded-card sm:w-[128px]',
          FOCUS_RING,
        )}
      >
        <Artwork url={anime.cover_url} shape="key" radius="card" />
      </Link>

      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
        <Link
          to={href}
          className={cx(
            'self-start rounded-thumb font-display text-[18px] leading-snug font-semibold text-text',
            FOCUS_RING,
          )}
        >
          {anime.title.preferred}
        </Link>
        {secondary === '' ? null : <p className="-mt-1 text-[13px] text-muted">{secondary}</p>}
        <SourceBadge source={anime.source} />
        <p className="text-[16px] leading-[1.6] text-soft">{pick.case}</p>
        <ListStatusControl
          animeId={anime.id}
          status={anime.list_status}
          label={`List status for ${anime.title.preferred}`}
          className="mt-auto max-w-[14rem] pt-1"
        />
      </div>
    </article>
  )
}

/**
 * One continuation: a show following on from something already on the list.
 * Compact by design — a row, not a card — because the argument for it is one
 * line and it must not compete with the picks above.
 */
function ContinuationRow({ entry }: { entry: RecContinuation }) {
  const { anime } = entry
  const href = `/anime/${String(anime.id)}`

  // `rowClass` rather than a `Row`: the row holds two links and a select, so
  // it cannot itself be the target without nesting interactive elements.
  // A `div`: the `Stagger` around the list supplies the `<li>`.
  return (
    <div className={rowClass()}>
      <Link to={href} className={cx('block w-[46px] shrink-0 rounded-thumb', FOCUS_RING)}>
        <Artwork url={anime.cover_url} shape="thumb" />
      </Link>

      <div className="min-w-0 flex-1">
        <Link
          to={href}
          className={cx(
            'rounded-thumb font-display text-[16px] leading-snug font-semibold text-text',
            FOCUS_RING,
          )}
        >
          {anime.title.preferred}
        </Link>
        <p className="mt-0.5 text-[13px] text-muted">{entry.because}</p>
      </div>

      <ListStatusControl
        animeId={anime.id}
        status={anime.list_status}
        label={`List status for ${anime.title.preferred}`}
        className="w-36 shrink-0"
      />
    </div>
  )
}

/**
 * Shows that follow on from the viewer's own list (a sequel to something they
 * finished, a film of something they are watching). Rendered only when the
 * run has some: an empty heading over an empty list is worse than silence.
 */
function ContinuationsPanel({ entries, appear }: { entries: RecContinuation[]; appear: boolean }) {
  if (entries.length === 0) return null

  return (
    <section className="mt-14">
      <h2 className={SECTION_CLASS}>New in your franchises</h2>
      <p className="mt-1.5 max-w-[66ch] text-[14px] text-soft">{CONTINUATIONS_INTRO}</p>
      <Stagger as="ul" appear={appear} className="mt-5 flex flex-col gap-1">
        {entries.map((entry) => (
          <ContinuationRow key={entry.anime.id} entry={entry} />
        ))}
      </Stagger>
    </section>
  )
}

/**
 * The stored newest run (FR-R5). It has no button of its own: "Get picks"
 * above is the only way to start a run, and since the box is pre-filled with
 * this run's own mood, pressing it on an untouched box *is* the spec's
 * refresh — one control, and no question about which mood it would use.
 */
function RunPanel({ run, appear }: { run: RecRun; appear: boolean }) {
  return (
    <section className="mt-14">
      <div className="min-w-0">
        <h2 className={SECTION_CLASS}>
          Picks for: {promptLabel(run.prompt)}{' '}
          <span className="font-sans text-[14px] font-normal tracking-normal text-muted">
            · {formatRelativeTime(run.created_at)}
          </span>
        </h2>
        <p className="mt-1.5 text-[13px] text-muted">{runSummary(run)}</p>
      </div>

      {run.picks.length === 0 ? (
        <p className="mt-4 text-[14px] text-soft">
          That run came back with nothing. Try again, or describe a different mood.
        </p>
      ) : (
        <Stagger appear={appear} className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-2">
          {run.picks.map((pick) => (
            <PickCard key={pick.anime.id} pick={pick} />
          ))}
        </Stagger>
      )}

      {/* Below the picks, and independent of them: a run that argued for
          nothing can still have found a sequel worth naming. */}
      <ContinuationsPanel entries={continuationsOf(run)} appear={appear} />
    </section>
  )
}

/**
 * The first load, in the page's own shape: the explanation, the mood panel,
 * then pick cards in the grid they land in. One "Loading…" for a screen
 * reader; the blocks are decoration.
 */
function RecsSkeleton() {
  return (
    <div role="status" className="mt-3">
      <span className="sr-only">Loading…</span>
      <div aria-hidden>
        <div className="flex max-w-[66ch] flex-col gap-2">
          <div className="skeleton-sweep h-3.5 w-full rounded-thumb" />
          <div className="skeleton-sweep h-3.5 w-full rounded-thumb" />
          <div className="skeleton-sweep h-3.5 w-2/3 rounded-thumb" />
        </div>
        <div className="skeleton-sweep mt-8 h-[188px] max-w-2xl rounded-card" />
        <div className="skeleton-sweep mt-14 h-6 w-64 rounded-thumb" />
        <div className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-2">
          {Array.from({ length: SKELETON_PICKS }, (_, i) => (
            <div key={i} className={cx(PANEL_CLASS, 'flex gap-4 p-4 sm:gap-5 sm:p-5')}>
              <div className="skeleton-sweep aspect-[2/3] w-[104px] shrink-0 rounded-card sm:w-[128px]" />
              <div className="flex flex-1 flex-col gap-2.5">
                <div className="skeleton-sweep h-4 w-3/4 rounded-thumb" />
                <div className="skeleton-sweep h-3 w-1/2 rounded-thumb" />
                <div className="skeleton-sweep mt-2 h-3.5 w-full rounded-thumb" />
                <div className="skeleton-sweep h-3.5 w-full rounded-thumb" />
                <div className="skeleton-sweep h-3.5 w-2/3 rounded-thumb" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

/**
 * Recommendations (spec §4.8 FR-R1/FR-R4/FR-R5, §5, roadmap M12).
 *
 * The whole page is one stored run plus the form that replaces it. The GET is
 * cheap and cached, so arriving here is instant; the POST is the ten-to-thirty
 * second one, which is why its failures are shown next to the button that
 * caused them rather than replacing the picks a person can still read.
 */
export function Recs() {
  const { data, isPending, isError, isFetching, error, refetch } = useRecs()
  const { data: me } = useMe()
  const runRecs = useRunRecs()

  const [prompt, setPrompt] = useState('')
  // Which run the box was last filled from. Syncing on the run's *id* rather
  // than on every render is what lets the box be both pre-filled and typed
  // in: a refetch, or a status change patching the cache, re-renders this
  // component with the same run and must not eat what is half-typed. A new
  // run — the one this page just made — is a new subject, so the box follows
  // it. Adjusting state during render is React's own answer to "reset state
  // when a prop changes"; it re-renders before committing, so nothing flashes.
  const [filledFrom, setFilledFrom] = useState<number | null>(null)
  const runId = data?.run?.id ?? null
  // A run shown from cache on arrival is there at once; a run that arrives
  // later — the first load, or the one "Get picks" just made — enters.
  const enter = useEntrance(!isPending, runId ?? 'none')
  if (runId !== filledFrom) {
    setFilledFrom(runId)
    setPrompt(data?.run?.prompt ?? '')
  }

  // An all-whitespace mood is not a mood: the server is told there was none.
  function start(mood: string) {
    const trimmed = mood.trim()
    runRecs.mutate(trimmed === '' ? null : trimmed)
  }

  if (isPending) {
    return (
      <section className="mx-auto max-w-5xl">
        <h1 className={TITLE_CLASS}>Recommendations</h1>
        <RecsSkeleton />
      </section>
    )
  }

  if (isError) {
    return (
      <section className="mx-auto max-w-5xl">
        <h1 className={TITLE_CLASS}>Recommendations</h1>
        <ErrorState
          className="mt-6"
          message={recsErrorMessage(error)}
          pending={isFetching}
          onRetry={() => {
            void refetch()
          }}
        />
      </section>
    )
  }

  const exhausted = data.remaining_today <= 0
  const run = data.run
  // Operational detail, and only for the person who can act on it. The server
  // sends the chain to admins alone; gating on the role as well means a stray
  // field could never leak it to a viewer.
  const models = me?.role === 'admin' ? chainLabel(data.chain ?? []) : ''

  return (
    <section className="mx-auto max-w-5xl">
      <h1 className={TITLE_CLASS}>Recommendations</h1>
      <p className="mt-3 max-w-[66ch] text-[15px] leading-[1.6] text-soft">{EXPLANATION}</p>

      {!data.configured ? (
        <EmptyState className="mt-8 max-w-[66ch]" message={NOT_CONFIGURED_MESSAGE} />
      ) : (
        <form
          className={cx(PANEL_CLASS, 'mt-8 max-w-2xl p-5 sm:p-6')}
          onSubmit={(event) => {
            event.preventDefault()
            start(prompt)
          }}
        >
          <label htmlFor="recs-prompt" className={LABEL_CLASS}>
            Mood (optional)
          </label>
          <textarea
            id="recs-prompt"
            rows={2}
            maxLength={MAX_PROMPT_LENGTH}
            placeholder={PLACEHOLDER}
            value={prompt}
            disabled={runRecs.isPending}
            onChange={(event) => {
              setPrompt(event.target.value)
            }}
            className={textareaClass}
          />
          <p className="mt-1.5 text-right text-[13px] text-muted tabular-nums">
            {prompt.length}/{MAX_PROMPT_LENGTH}
          </p>

          <div className="mt-4 flex flex-wrap items-center gap-4">
            <Button
              type="submit"
              variant="primary"
              iconLeft={runRecs.isPending ? <Spinner /> : null}
              disabled={runRecs.isPending || exhausted}
            >
              {runRecs.isPending ? RUNNING_LABEL : 'Get picks'}
            </Button>
            <Chip tone={exhausted ? 'watched' : 'soon'} size="md">
              {remainingLabel(data.remaining_today, data.limit_per_day)}
            </Chip>
          </div>

          {models === '' ? null : <p className="mt-3 text-[13px] text-muted">Models: {models}</p>}

          {runRecs.isError ? (
            <p role="alert" className={`mt-3 ${FIELD_ERROR_CLASS}`}>
              {recsErrorMessage(runRecs.error)}
            </p>
          ) : null}
        </form>
      )}

      {run === null ? (
        <EmptyState className="mt-14 max-w-[66ch]" message={EMPTY_STATE} />
      ) : (
        <RunPanel run={run} appear={enter} />
      )}
    </section>
  )
}
