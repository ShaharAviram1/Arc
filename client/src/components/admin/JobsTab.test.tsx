/**
 * The Jobs tab's controls (M22 T12a, spec FR-D6): which action shows for
 * which status and policy, the server's sentences in every confirmation, the
 * server's refusals shown, the recurring panel's three answers, pausing, the
 * stuck filter, the detail drawer, and the poll.
 *
 * Rendered inside `MotionProvider` (architecture.md §3, the Motion test
 * contract): the dialogs enter and leave through Motion, so a test that
 * closes one flushes the frames before asserting it has gone.
 */

import { QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { JobsTab } from '@/components/admin/JobsTab'
import { MotionProvider } from '@/components/ui'
import { JOBS_REFETCH_MS, type JobRow } from '@/lib/admin'
import { createQueryClient } from '@/lib/queryClient'
import {
  ADMIN_SELF,
  DUPLICATE_RUN_WARNING,
  JOB_TYPES,
  JOBS_SUMMARY,
  NARROWING_REFUSAL,
  NEVER_RELEASE_WARNING,
  PREPARE_CLEANUP,
  SEARCH_REASON,
  WANTS_PAUSE_WARNING,
  job,
} from '@/test/adminFixtures'
import { jsonBodyOf, mockApi, requestsMade, type MockRoutes } from '@/test/apiMock'
import { flushMotion } from '@/test/motionFrames'

const LIST = 'GET /api/jobs?limit=50&offset=0'
const SUMMARY = 'GET /api/jobs/summary'
const TYPES = 'GET /api/jobs/types'

const NOW = Date.now()
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString()

const PENDING = job({ id: 201, type: 'compute_wants', status: 'pending' })
const PENDING_PAUSED = job({ id: 202, type: 'transcode', status: 'pending' })
const RUNNING_INTERRUPT = job({
  id: 203,
  type: 'transcode',
  status: 'running',
  started_at: ago(30),
  locked_by: 'worker-1',
  locked_at: ago(30),
})
const RUNNING_NEVER = job({
  id: 204,
  type: 'search_release',
  status: 'running',
  started_at: ago(300),
  locked_at: ago(300),
})
/** A stop asked 10 s ago: the server says Release opens in 50 s. */
const STOP_FRESH = job({
  id: 205,
  type: 'search_release',
  status: 'running',
  started_at: ago(300),
  stop_requested_at: ago(10),
  stop_requested_by: ADMIN_SELF.id,
  stop_requested_by_email: ADMIN_SELF.email,
  release_opens_at: ago(-50),
})
/** A stop asked two minutes ago and unanswered: the server says releasable. */
const STOP_STALE = job({
  id: 206,
  type: 'search_release',
  status: 'running',
  started_at: ago(600),
  stop_requested_at: ago(120),
  stop_requested_by: ADMIN_SELF.id,
  stop_requested_by_email: ADMIN_SELF.email,
  releasable: true,
  release_opens_at: ago(60),
})
const FAILED = job({
  id: 207,
  type: 'transcode',
  status: 'failed',
  attempts: 5,
  last_error: 'ffmpeg exited with 1',
  finished_at: ago(60),
})
const CANCELLED = job({ id: 208, type: 'compute_wants', status: 'cancelled' })
const DONE = job({ id: 209, type: 'compute_wants', status: 'done', finished_at: ago(60) })

const ROWS: JobRow[] = [
  PENDING,
  RUNNING_INTERRUPT,
  RUNNING_NEVER,
  STOP_FRESH,
  STOP_STALE,
  FAILED,
  CANCELLED,
  DONE,
]

const BASE: MockRoutes = {
  [LIST]: { body: ROWS },
  [SUMMARY]: { body: JOBS_SUMMARY },
  [TYPES]: { body: JOB_TYPES },
}

function renderTab(routes: MockRoutes = {}) {
  const fetchMock = mockApi({ ...BASE, ...routes })
  render(
    <MotionProvider>
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <JobsTab />
        </MemoryRouter>
      </QueryClientProvider>
    </MotionProvider>,
  )
  return fetchMock
}

async function openTab(routes: MockRoutes = {}) {
  const fetchMock = renderTab(routes)
  await screen.findByRole('table', { name: 'Jobs' })
  // The policy table feeds every row's controls; wait for it too.
  await screen.findByRole('region', { name: 'Recurring tasks' })
  return fetchMock
}

/** The table row for one job id. */
function row(id: number): HTMLElement {
  const table = screen.getByRole('table', { name: 'Jobs' })
  const cell = within(table).getByText(String(id), { selector: 'td' })
  const tr = cell.closest('tr')
  if (tr === null) throw new Error(`no row for job ${String(id)}`)
  return tr
}

function buttonsIn(element: HTMLElement): string[] {
  return within(element)
    .getAllByRole('button')
    .map((button) => button.textContent)
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Jobs tab — row actions per status and policy (FR-D6)', () => {
  it('offers each action only where the status and the policy allow it', async () => {
    await openTab()

    expect(buttonsIn(row(PENDING.id))).toEqual(['Run now', 'Cancel', 'Details'])
    // Running, interruptible, no stop asked, worker alive: Stop, no Release.
    expect(buttonsIn(row(RUNNING_INTERRUPT.id))).toEqual(['Stop', 'Details'])
    expect(buttonsIn(row(RUNNING_NEVER.id))).toEqual(['Stop', 'Details'])
    expect(buttonsIn(row(FAILED.id))).toEqual(['Retry', 'Details'])
    expect(buttonsIn(row(CANCELLED.id))).toEqual(['Retry', 'Details'])
    expect(buttonsIn(row(DONE.id))).toEqual(['Details'])
  })

  it('keeps Release closed, with the reason, until a stop has gone unanswered 60 s', async () => {
    await openTab()

    const fresh = row(STOP_FRESH.id)
    const release = within(fresh).getByRole('button', { name: 'Release' })
    expect(release).toBeDisabled()
    expect(release).toHaveAccessibleDescription(/Stop asked; Release opens at/)
    expect(within(fresh).getByText('stop asked')).toBeInTheDocument()

    expect(within(row(STOP_STALE.id)).getByRole('button', { name: 'Release' })).toBeEnabled()
  })

  it('opens Release when the server says a row is releasable (a worker not responding)', async () => {
    // With a stale heartbeat the server marks every running row releasable.
    await openTab({
      [SUMMARY]: { body: { ...JOBS_SUMMARY, worker: { heartbeat_at: ago(900), alive: false } } },
      [LIST]: {
        body: ROWS.map((row) => (row.status === 'running' ? { ...row, releasable: true } : row)),
      },
    })

    expect(within(row(RUNNING_INTERRUPT.id)).getByRole('button', { name: 'Release' })).toBeEnabled()
    expect(within(row(RUNNING_NEVER.id)).getByRole('button', { name: 'Release' })).toBeEnabled()
  })

  it('disables Run now on a paused type with the server’s reason', async () => {
    const paused = JOB_TYPES.map((info) =>
      info.type === 'transcode' ? { ...info, paused: true, paused_at: ago(60) } : info,
    )
    await openTab({
      [LIST]: { body: [PENDING_PAUSED] },
      [TYPES]: { body: paused },
    })

    const runNow = within(row(PENDING_PAUSED.id)).getByRole('button', { name: 'Run now' })
    expect(runNow).toBeDisabled()
    expect(runNow).toHaveAccessibleDescription('transcode is paused; unpause it to run this job.')
  })

  it('runs a pending job now and shows a 409 from run-now', async () => {
    const fetchMock = await openTab({
      [`POST /api/jobs/${String(PENDING.id)}/run-now`]: {
        status: 409,
        body: { detail: 'compute_wants is paused; unpause it to run this job.' },
      },
    })

    await userEvent.click(within(row(PENDING.id)).getByRole('button', { name: 'Run now' }))

    expect(await within(row(PENDING.id)).findByRole('alert')).toHaveTextContent(
      'compute_wants is paused; unpause it to run this job.',
    )
    expect(requestsMade(fetchMock)).toContain(`POST /api/jobs/${String(PENDING.id)}/run-now`)
  })

  it('refetches the list after an action settles', async () => {
    const fetchMock = await openTab({
      [`POST /api/jobs/${String(FAILED.id)}/retry`]: { body: { ...FAILED, status: 'pending' } },
    })
    const before = requestsMade(fetchMock).filter((request) => request === LIST).length

    await userEvent.click(within(row(FAILED.id)).getByRole('button', { name: 'Retry' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock).filter((request) => request === LIST).length).toBeGreaterThan(
        before,
      )
    })
  })
})

describe('Jobs tab — Stop', () => {
  it('names the type’s cleanup from the server policy, and asks the worker to stop', async () => {
    const fetchMock = await openTab({
      [`POST /api/jobs/${String(RUNNING_INTERRUPT.id)}/stop`]: {
        status: 202,
        body: { ...RUNNING_INTERRUPT, stop_requested_at: ago(0), stop_requested_by: 2 },
      },
    })

    await userEvent.click(within(row(RUNNING_INTERRUPT.id)).getByRole('button', { name: 'Stop' }))
    const dialog = await screen.findByRole('dialog', {
      name: 'Stop job #203, Prepare (burn-in encode)?',
    })
    expect(dialog).toHaveTextContent(PREPARE_CLEANUP)
    // Focus lands on the safe choice.
    expect(within(dialog).getByRole('button', { name: 'Keep it running' })).toHaveFocus()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Stop it' }))

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(
        `POST /api/jobs/${String(RUNNING_INTERRUPT.id)}/stop`,
      )
    })
    await flushMotion()
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
  })

  it('on a type that is never interrupted, shows the reason and what Release allows after 60 s', async () => {
    const refused = `${SEARCH_REASON} You may release it if it has not finished in 60 s.`
    await openTab({
      [`POST /api/jobs/${String(RUNNING_NEVER.id)}/stop`]: {
        status: 409,
        body: { detail: refused },
      },
    })

    await userEvent.click(within(row(RUNNING_NEVER.id)).getByRole('button', { name: 'Stop' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent(SEARCH_REASON)
    expect(dialog).toHaveTextContent('You may release it if it has not finished in 60 s.')
    expect(within(dialog).queryByText(/What it leaves behind/)).not.toBeInTheDocument()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Record the stop' }))

    // The server's 409 is shown under the row, word for word.
    expect(await within(row(RUNNING_NEVER.id)).findByRole('alert')).toHaveTextContent(refused)
  })

  it('shows a 409 from stop when the job finished under the click', async () => {
    await openTab({
      [`POST /api/jobs/${String(RUNNING_INTERRUPT.id)}/stop`]: {
        status: 409,
        body: { detail: 'a done job cannot be stopped; it is not running.' },
      },
    })

    await userEvent.click(within(row(RUNNING_INTERRUPT.id)).getByRole('button', { name: 'Stop' }))
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Stop it' }),
    )

    expect(await within(row(RUNNING_INTERRUPT.id)).findByRole('alert')).toHaveTextContent(
      'a done job cannot be stopped; it is not running.',
    )
  })

  it('closes the confirmation on Escape without stopping anything', async () => {
    const fetchMock = await openTab()

    const stop = within(row(RUNNING_INTERRUPT.id)).getByRole('button', { name: 'Stop' })
    await userEvent.click(stop)
    await screen.findByRole('dialog')
    await userEvent.keyboard('{Escape}')
    await flushMotion()

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(stop).toHaveFocus()
    expect(requestsMade(fetchMock).some((request) => request.endsWith('/stop'))).toBe(false)
  })
})

describe('Jobs tab — Release', () => {
  it('shows the duplicate-run warning and sends the chosen `then` after the typed confirmation', async () => {
    const path = `/api/jobs/${String(STOP_STALE.id)}/release`
    const fetchMock = await openTab({
      [`POST ${path}`]: { body: { ...STOP_STALE, status: 'pending' } },
    })

    await userEvent.click(within(row(STOP_STALE.id)).getByRole('button', { name: 'Release' }))
    const dialog = await screen.findByRole('dialog', { name: 'Release job #206?' })
    // The server's warning, which carries the duplicate-run sentence too.
    expect(dialog).toHaveTextContent(NEVER_RELEASE_WARNING)
    expect(dialog).toHaveTextContent(/may run twice/)
    // A type that may be mid-step outside Arc starts on the safe choice.
    expect(within(dialog).getByRole('radio', { name: 'Cancel it' })).toBeChecked()

    const release = within(dialog).getByRole('button', { name: 'Release' })
    expect(release).toBeDisabled()
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Put it back in the queue' }))
    await userEvent.type(within(dialog).getByLabelText('Type 206 to confirm'), '206')
    expect(release).toBeEnabled()
    await userEvent.click(release)

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(`POST ${path}`)
    })
    const call = fetchMock.mock.calls.find(
      ([input, init]) => input === path && init?.method === 'POST',
    )
    expect(jsonBodyOf(call?.[1])).toEqual({ then: 'requeue' })
  })

  it('opens Release once the server’s release time has passed, with the type’s own warning', async () => {
    // The row was listed before its 60 s ran out; the time the server named has
    // passed since, so Release opens without waiting for the next poll.
    const waited = job({
      ...RUNNING_INTERRUPT,
      stop_requested_at: ago(61),
      stop_requested_by: ADMIN_SELF.id,
      release_opens_at: ago(1),
    })
    await openTab({ [LIST]: { body: [waited] } })

    const release = within(row(waited.id)).getByRole('button', { name: 'Release' })
    expect(release).toBeEnabled()
    await userEvent.click(release)
    const dialog = await screen.findByRole('dialog', { name: 'Release job #203?' })
    expect(dialog).toHaveTextContent(DUPLICATE_RUN_WARNING)
    expect(dialog).not.toHaveTextContent(/outside Arc/)
    expect(within(dialog).getByRole('radio', { name: 'Put it back in the queue' })).toBeChecked()
  })

  it('sends cancel by default and shows the server’s 409', async () => {
    const path = `/api/jobs/${String(STOP_STALE.id)}/release`
    const refused =
      'this job cannot be released yet: the worker is alive and no stop has gone unanswered for 60 seconds. Stop it first, or wait.'
    const fetchMock = await openTab({
      [`POST ${path}`]: { status: 409, body: { detail: refused } },
    })

    await userEvent.click(within(row(STOP_STALE.id)).getByRole('button', { name: 'Release' }))
    const dialog = await screen.findByRole('dialog')
    await userEvent.type(within(dialog).getByLabelText('Type 206 to confirm'), '206')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Release' }))

    expect(await within(row(STOP_STALE.id)).findByRole('alert')).toHaveTextContent(refused)
    const call = fetchMock.mock.calls.find(
      ([input, init]) => input === path && init?.method === 'POST',
    )
    expect(jsonBodyOf(call?.[1])).toEqual({ then: 'cancel' })
  })
})

describe('Jobs tab — recurring tasks', () => {
  const RUN = 'POST /api/jobs/recurring/compute_wants/run'
  const ROW_BODY = { ...PENDING, id: 300 }

  async function runWants(response: MockRoutes[string]) {
    const fetchMock = await openTab({ [RUN]: response })
    const panel = screen.getByRole('region', { name: 'Recurring tasks' })
    expect(panel).toHaveTextContent('every 15 minutes')
    await userEvent.click(within(panel).getByRole('button', { name: 'Run Recompute wants now' }))
    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(RUN)
    })
    return panel
  }

  it('lists each recurring type with its last and next run', async () => {
    await openTab()
    const panel = screen.getByRole('region', { name: 'Recurring tasks' })

    expect(within(panel).getByText('Recompute wants')).toBeInTheDocument()
    expect(within(panel).getByText('Retention sweep')).toBeInTheDocument()
    expect(within(panel).queryByText('Search for a release')).not.toBeInTheDocument()
    expect(within(panel).getByText('failed')).toBeInTheDocument()
    expect(within(panel).getByText(/Next run: unknown/)).toBeInTheDocument()
  })

  it('says a new run was queued (202)', async () => {
    const panel = await runWants({
      status: 202,
      body: { ...ROW_BODY, already_queued: false, already_running: false },
    })
    expect(await within(panel).findByRole('status')).toHaveTextContent(
      'Queued as job #300; it runs next.',
    )
  })

  it('says a waiting one was made due (200 already_queued)', async () => {
    const panel = await runWants({
      body: { ...ROW_BODY, already_queued: true, already_running: false },
    })
    expect(await within(panel).findByRole('status')).toHaveTextContent(
      'Already waiting as job #300; it is now due at once.',
    )
  })

  it('says one is already running (200 already_running)', async () => {
    const panel = await runWants({
      body: { ...ROW_BODY, status: 'running', already_queued: false, already_running: true },
    })
    expect(await within(panel).findByRole('status')).toHaveTextContent(
      'Already running as job #300; nothing new was queued.',
    )
  })

  it('shows a 409 from the recurring run', async () => {
    const panel = await runWants({
      status: 409,
      body: { detail: 'compute_wants is paused; unpause it to run this task.' },
    })
    expect(await within(panel).findByRole('alert')).toHaveTextContent(
      'compute_wants is paused; unpause it to run this task.',
    )
  })
})

describe('Jobs tab — pausing a type', () => {
  it('asks first with the server’s warning, then pauses', async () => {
    const fetchMock = await openTab({
      'PUT /api/jobs/types/compute_wants/pause': { status: 204 },
    })

    await userEvent.click(screen.getByRole('button', { name: 'Pause Recompute wants' }))
    const dialog = await screen.findByRole('dialog', { name: 'Pause Recompute wants?' })
    expect(dialog).toHaveTextContent(WANTS_PAUSE_WARNING)
    expect(requestsMade(fetchMock)).not.toContain('PUT /api/jobs/types/compute_wants/pause')

    await userEvent.click(within(dialog).getByRole('button', { name: 'Pause it' }))
    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('PUT /api/jobs/types/compute_wants/pause')
    })
  })

  it('disables a paused sweep’s Run now, and resumes without a confirmation', async () => {
    const paused = JOB_TYPES.map((info) =>
      info.type === 'compute_wants' ? { ...info, paused: true, paused_at: ago(600) } : info,
    )
    const fetchMock = await openTab({
      [TYPES]: { body: paused },
      [SUMMARY]: { body: { ...JOBS_SUMMARY, paused_types: ['compute_wants'] } },
      'DELETE /api/jobs/types/compute_wants/pause': { status: 204 },
    })

    // The chip naming paused types is the Admin header's now (T12b; Admin.test).
    expect(screen.queryByText('Paused: Recompute wants')).not.toBeInTheDocument()
    // A paused sweep's Run now would be refused, so it is off with the reason.
    const runNow = await screen.findByRole('button', { name: 'Run Recompute wants now' })
    await waitFor(() => {
      expect(runNow).toBeDisabled()
    })
    expect(runNow).toHaveAccessibleDescription(
      'compute_wants is paused; unpause it to run this task.',
    )

    await userEvent.click(screen.getByRole('button', { name: 'Resume Recompute wants' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain('DELETE /api/jobs/types/compute_wants/pause')
    })
  })

  it('offers no Pause for a type that may not be paused, and says why', async () => {
    await openTab()

    const group = screen.getByRole('region', { name: 'Acquisition' })
    expect(within(group).getByText(NARROWING_REFUSAL)).toBeInTheDocument()
    expect(
      within(group).queryByRole('button', { name: 'Pause Cancel a download' }),
    ).not.toBeInTheDocument()
  })

  it('shows a 409 from pausing', async () => {
    await openTab({
      'PUT /api/jobs/types/compute_wants/pause': {
        status: 409,
        body: { detail: 'compute_wants cannot be paused' },
      },
    })

    await userEvent.click(screen.getByRole('button', { name: 'Pause Recompute wants' }))
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Pause it' }),
    )
    expect(await screen.findByText('compute_wants cannot be paused')).toBeInTheDocument()
  })
})

describe('Jobs tab — filters and polling', () => {
  it('sends stuck=1 for the stuck filter', async () => {
    const stuckPath = 'GET /api/jobs?stuck=1&limit=50&offset=0'
    const fetchMock = await openTab({ [stuckPath]: { body: [STOP_STALE] } })

    const toggle = screen.getByRole('button', { name: 'Stuck only' })
    await userEvent.click(toggle)

    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(stuckPath)
    })
  })

  it('feeds the type filter from the server’s types and puts the choice in the request', async () => {
    const typePath = 'GET /api/jobs?type=transcode&limit=50&offset=0'
    const fetchMock = await openTab({ [typePath]: { body: [FAILED] } })

    await userEvent.selectOptions(
      screen.getByLabelText('Type'),
      'Prepare (burn-in encode) (transcode)',
    )

    await waitFor(() => {
      expect(requestsMade(fetchMock)).toContain(typePath)
    })
  })

  it('polls the list, the summary and the types', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const fetchMock = await openTab()
    const count = (path: string) =>
      requestsMade(fetchMock).filter((request) => request === path).length
    const before = { list: count(LIST), summary: count(SUMMARY), types: count(TYPES) }

    await act(async () => {
      await vi.advanceTimersByTimeAsync(JOBS_REFETCH_MS + 100)
    })

    await waitFor(() => {
      expect(count(LIST)).toBeGreaterThan(before.list)
      expect(count(SUMMARY)).toBeGreaterThan(before.summary)
      expect(count(TYPES)).toBeGreaterThan(before.types)
    })
  })
})

describe('Jobs tab — the detail drawer', () => {
  const LOG = 'INFO starting encode\nWARNING ffmpeg: height not divisible by 2\nERROR exited with 1'

  it('shows the payload, the stop and the log tail, and closes on Escape returning focus', async () => {
    const detail = {
      ...STOP_STALE,
      payload: { episode_id: 42 },
      last_error: 'still searching',
      log_tail: LOG,
    }
    await openTab({ [`GET /api/jobs/${String(STOP_STALE.id)}`]: { body: detail } })

    const details = within(row(STOP_STALE.id)).getByRole('button', { name: 'Details' })
    await userEvent.click(details)

    const drawer = await screen.findByRole('dialog', {
      name: 'Job #206 · Search for a release',
    })
    expect(await within(drawer).findByLabelText('Log tail')).toHaveTextContent(
      'WARNING ffmpeg: height not divisible by 2',
    )
    expect(within(drawer).getByLabelText('Payload')).toHaveTextContent('"episode_id": 42')
    expect(within(drawer).getByLabelText('Last error')).toHaveTextContent('still searching')
    expect(await within(drawer).findByText(ADMIN_SELF.email)).toBeInTheDocument()

    await userEvent.keyboard('{Escape}')
    await flushMotion()

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(details).toHaveFocus()
  })

  it('copies the log tail', async () => {
    const writeText = vi.fn(() => Promise.resolve())
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    await openTab({
      [`GET /api/jobs/${String(FAILED.id)}`]: { body: { ...FAILED, log_tail: LOG } },
    })

    await userEvent.click(within(row(FAILED.id)).getByRole('button', { name: 'Details' }))
    const drawer = await screen.findByRole('dialog')
    await userEvent.click(await within(drawer).findByRole('button', { name: 'Copy log' }))

    expect(writeText).toHaveBeenCalledWith(LOG)
    expect(await within(drawer).findByText('Copied to the clipboard.')).toBeInTheDocument()
  })

  it('keeps Tab inside the drawer', async () => {
    await openTab({
      [`GET /api/jobs/${String(DONE.id)}`]: { body: { ...DONE, log_tail: null } },
    })

    await userEvent.click(within(row(DONE.id)).getByRole('button', { name: 'Details' }))
    const drawer = await screen.findByRole('dialog')
    await within(drawer).findByLabelText('Payload')

    for (let step = 0; step < 8; step += 1) {
      await userEvent.tab()
      expect(drawer.contains(document.activeElement)).toBe(true)
    }
  })
})

describe('Jobs tab — not an admin', () => {
  it('offers no control when the server refuses the caller', async () => {
    const refused = { status: 403, body: { detail: 'admin only' } }
    renderTab({ [LIST]: refused, [SUMMARY]: refused, [TYPES]: refused })

    expect(
      (await screen.findAllByText('That needs an administrator account.')).length,
    ).toBeGreaterThan(0)
    expect(screen.queryByRole('table', { name: 'Jobs' })).not.toBeInTheDocument()
    for (const name of ['Run now', 'Stop', 'Release', 'Retry', 'Pause', 'Cancel']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    }
  })
})
