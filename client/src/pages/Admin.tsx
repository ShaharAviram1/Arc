/**
 * Admin (spec §4.10 FR-D1–FR-D4, §4.9 FR-T4, §5, roadmap M14).
 *
 * Five tabs over one role-gated page. The gate is the router's
 * (`RequireAdmin`), not this component's: every endpoint below is admin-only on
 * the server too, so the tab bar is a convenience and never the control.
 *
 * The tab lives in `?tab=`, which is the difference between a page you can send
 * someone and one you can only describe. It is written with `replace`, so
 * flipping through five tabs does not put five entries between the admin and
 * wherever they came from. An unknown or missing value falls back to Users
 * rather than erroring — a mistyped query string should show the page, not a
 * blank.
 *
 * M22 (T12b): the redesign's look — a Sora title, the sections as a
 * `Segmented` pill, surface panels with hairlines — and, in the header on
 * every tab, the chip naming the job types an admin has paused (FR-D6 item 6).
 * The chip reads the jobs summary at a gentle minute's poll off the Jobs tab
 * (the Jobs tab polls the same entry every 15 s while it is open), and the
 * types' labels only while something is paused.
 *
 * FR-D4 — the match-review queue — is not a tab. That queue already has a page
 * of its own with candidates, LLM suggestions and the confirm flow (M13), and a
 * second, thinner copy of it here would be a worse one. What belongs here is
 * the *pointer*: how many files are waiting, and a way in.
 */

import { Link, useSearchParams } from 'react-router-dom'
import { AcquisitionTab } from '@/components/admin/AcquisitionTab'
import { JobsTab } from '@/components/admin/JobsTab'
import { PausedTypesChip } from '@/components/admin/jobs/TypesPanel'
import { RulesTab } from '@/components/admin/RulesTab'
import { StorageTab } from '@/components/admin/StorageTab'
import { UsersTab } from '@/components/admin/UsersTab'
import { cx, FOCUS_RING, Segmented } from '@/components/ui'
import {
  ADMIN_TABS,
  ADMIN_TAB_LABELS,
  HEADER_REFETCH_MS,
  adminTabFrom,
  useJobsSummary,
  useJobTypeLabels,
  type AdminTab,
} from '@/lib/admin'
import { useReviewSummary } from '@/lib/review'

const EXPLANATION =
  'Everything here applies to the whole server, not to your own account: the accounts that may ' +
  'sign in, the rules acquisition and retention run on, and what the worker is doing with them.'

const TAB_OPTIONS = ADMIN_TABS.map((value) => ({ value, label: ADMIN_TAB_LABELS[value] }))

/** FR-D4: the count, and the way to the queue that already exists (M13). */
function ReviewLink() {
  const { data } = useReviewSummary()
  const pending = data?.pending ?? 0

  return (
    <p className="mt-3 text-[14px] text-soft">
      {pending === 0
        ? 'Nothing is waiting in the match-review queue.'
        : `${pending === 1 ? '1 file is' : `${String(pending)} files are`} waiting in the match-review queue.`}{' '}
      <Link to="/review" className={cx('text-accent underline underline-offset-2', FOCUS_RING)}>
        Open the review queue
      </Link>
    </p>
  )
}

/** FR-D6 item 6: which job types are paused, on every tab. Nothing when none is. */
function HeaderPausedChip() {
  const summary = useJobsSummary(HEADER_REFETCH_MS)
  const paused = summary.data?.paused_types ?? []
  const types = useJobTypeLabels(paused.length > 0)
  if (paused.length === 0) return null
  return (
    <div className="mt-4">
      <PausedTypesChip paused={paused} types={types} />
    </div>
  )
}

export function Admin() {
  const [searchParams, setSearchParams] = useSearchParams()
  const tab = adminTabFrom(searchParams.get('tab'))

  function select(next: AdminTab) {
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current)
        params.set('tab', next)
        return params
      },
      { replace: true },
    )
  }

  return (
    <section className="mx-auto max-w-6xl">
      <header>
        <h1 className="font-display text-[32px] leading-[1.08] font-semibold tracking-[-0.028em] text-text sm:text-[40px]">
          Admin
        </h1>
        <p className="mt-3 max-w-[66ch] text-[15px] leading-[1.6] text-soft sm:text-[16px]">
          {EXPLANATION}
        </p>
        <ReviewLink />
        <HeaderPausedChip />
      </header>

      <Segmented
        label="Admin sections"
        options={TAB_OPTIONS}
        value={tab}
        onChange={select}
        className="mt-6"
      />

      {/* One tab at a time, so the tabs that poll stop polling when they are
          left and a half-edited form does not survive a detour through another
          tab and come back looking authoritative. */}
      <div className="mt-8">
        {tab === 'users' ? (
          <UsersTab />
        ) : tab === 'rules' ? (
          <RulesTab />
        ) : tab === 'jobs' ? (
          <JobsTab />
        ) : tab === 'storage' ? (
          <StorageTab />
        ) : (
          <AcquisitionTab />
        )}
      </div>
    </section>
  )
}
