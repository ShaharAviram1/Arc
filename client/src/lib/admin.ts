/**
 * Admin data layer (spec §4.10 FR-D1–FR-D4, §4.9 FR-T4, roadmap M14).
 *
 * Everything the admin page needs, in one module because the page is one page:
 * accounts and invites, the rules that drive acquisition and retention, the
 * job queue, disk, and what qBittorrent is doing. The tabs are separate
 * components; the wire is not, and splitting it per tab would mean five files
 * that each re-derive the same error vocabulary.
 *
 * Two habits run through it. First, **nothing is patched optimistically**: an
 * admin action changes server-side arithmetic (a count, a queue, a sweep's
 * verdict), the round trip is cheap, and a table that briefly disagrees with
 * the server is worse than one that lags by 200 ms. Second, **every operational
 * POST answers with a job row, not a result** — the server queues the work
 * (`arc/api/acquisition.py`, `arc/api/retention.py`) — so the pages say
 * "queued", never "done".
 *
 * The one exception is pause/resume, which is a `settings` row and answers with
 * the flag as it now stands: the button is a toggle, and the sidebar's
 * "Acquisition paused" note has to agree with it, so both share
 * `acquisitionStatusQueryKey`.
 *
 * One thing here is *not* only for the admin page. The per-show override editor
 * (M16) is on the show page as well as in Admin → Rules, because the question
 * "why is this show downloading 720p?" is asked on both — so `useSaveOverride`,
 * `useRemoveOverride` and the two helpers beside them live with the rest of the
 * `settings` wire rather than being written twice.
 */

import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query'
import { ApiError, apiFetch } from '@/lib/api'
import { acquisitionStatusQueryKey, type AcquisitionStatus } from '@/lib/acquisition'
import { ANIME_QUERY_KEY, animeQueryKey, type RuleOverride } from '@/lib/anime'
import { errorDetail, type Role } from '@/lib/auth'

/**
 * Byte sizes and coarse timestamps read the same everywhere in Arc, so the
 * admin page borrows the two formatters that already exist rather than growing
 * a second pair that rounds differently. Re-exported so a tab has one import.
 */
export { formatSize as formatBytes } from '@/lib/review'
export { formatRelativeTime } from '@/lib/recs'

/* --- Wire shapes: users and invites (FR-D1) --------------------------- */

/** `GET /api/users` — the server's `UserAdminOut`. */
export interface AdminAccount {
  id: number
  email: string
  role: Role
  timezone: string
  created_at: string
  is_active: boolean
  /**
   * M22 (FR-E3): when this account's most recent password reset **email**
   * went out; null when none was (never, or only copied links).
   */
  last_reset_sent_at: string | null
}

/** `PATCH /api/users/{id}` — omitted fields are left alone. */
export interface UserPatch {
  is_active?: boolean
  role?: Role
}

/** Where an invite stands, as the server computes it. */
export type InviteStatus = 'pending' | 'used' | 'expired'

/** `GET /api/invites` — the server's `InviteOut`. Never carries a token. */
export interface InviteRow {
  id: number
  email: string | null
  created_by: number | null
  created_at: string
  expires_at: string
  used_at: string | null
  /** M22: when the `invite_email` job sent it; null for a shown link or one not sent yet. */
  sent_at: string | null
  /** M22: the admin asked for it to be emailed. With `sent_at` null it reads "not sent". */
  emailed: boolean
  status: InviteStatus
}

/** `POST /api/invites` body. A null address leaves the link open to anyone. */
export interface InviteCreate {
  email: string | null
  expires_in_hours: number
  /**
   * M22 (FR-E3): email the link instead of showing it. The server honours it
   * only for an address-bound invite while email is configured.
   */
  send_email?: boolean
}

/**
 * `POST /api/invites` response — the only sight of the token there will ever
 * be. The server stores `sha256(token)`, so an admin who navigates away
 * without copying the link has to issue a new invite.
 */
export interface InviteCreated {
  id: number
  email: string | null
  expires_at: string
  /** Null for an emailed invite: nobody but the invitee ever sees its link. */
  token: string | null
  url: string | null
  /** M22: true when the server is emailing it instead of showing it. */
  emailed: boolean
}

/* --- Wire shapes: account email and password reset (FR-E1, FR-E3) ---- */

/** `GET /api/admin/email` — the SMTP configuration, never its password. */
export interface EmailStatus {
  configured: boolean
  host: string | null
  port: number
  /** `starttls`, `tls` or `none`. */
  tls: string
  from: string | null
}

/** `POST /api/admin/email/test` — 202, the job that sends it. */
export interface EmailTestQueued {
  job_id: number
}

export type ResetDelivery = 'link' | 'email'

/** `POST /api/users/{id}/password-reset` body. */
export interface PasswordResetCreate {
  deliver: ResetDelivery
  expires_in_hours: number
}

/**
 * Its answer: 201 with `url` (shown once, kept only by the dialog that asked)
 * or 202 with `emailed` and no `url`.
 */
export interface PasswordResetCreated {
  url: string | null
  expires_at: string
  emailed: boolean
}

/** The server's `ADMIN_DEFAULT_HOURS`, `ADMIN_MIN_HOURS`, `ADMIN_MAX_HOURS`. */
export const RESET_DEFAULT_HOURS = 24
export const RESET_MIN_HOURS = 1
export const RESET_MAX_HOURS = 72

/** Said under a copied reset link: why it will not be here later. */
export const RESET_SHOWN_ONCE =
  'Shown once: Arc keeps only a hash of it. Copy it now; if it is lost, make a new one, which ' +
  'also ends this one.'

/** Said instead of the Email choice while email is not configured (FR-E3). */
export const RESET_EMAIL_OFF =
  'Email is not configured on this server, so the link can only be copied and passed on by hand.'

/** Said beside an invite that was to be emailed and has not gone out. */
export const INVITE_NOT_SENT_HINT =
  'Not sent yet: the send may still be queued or may have failed (see Jobs). If it does not go ' +
  'out, revoke it and issue it again.'

/** The server's own default and ceiling for `expires_in_hours`. */
export const DEFAULT_EXPIRY_HOURS = 168
export const MAX_EXPIRY_HOURS = 720

/* --- Wire shapes: rules (FR-D2, FR-T5) -------------------------------- */

/**
 * The editable rules, keyed exactly as `settings` stores them
 * (`arc/models/settings.py`), because a client-side rename is one more place
 * for the two to drift.
 */
export interface SettingsValues {
  preferred_groups: string[]
  preferred_resolution: string | null
  fallback_resolution: string | null
  look_ahead_n: number
  /** Episodes ahead kept for a thinly seeded show instead of N (FR-A1): 0..10. */
  look_ahead_slow: number
  /** Fewer seeders than this on a show's newest fetch makes it thinly seeded (FR-A1): 0..500, 0 = never. */
  slow_swarm_seeders: number
  /** K — shows one user may have fetching at once (FR-A10); 0 is no cap. */
  slot_cap_k: number
  /**
   * Episodes one user may have fetching on request at once (FR-A14, M21):
   * 0..20, 0 = no cap, like `slot_cap_k`.
   */
  demand_max_open: number
  grace_days_g: number
  unwatched_days_d: number
  /**
   * Hours a watched episode's files survive the last completion under M20's
   * delete-after-watching rule (FR-T1, M20 T8): 0..168, 0 = at the next hourly sweep.
   */
  watched_grace_hours: number
  /** The storage floor in whole GB (spec §4.9 FR-T6); 0 turns the guard off. */
  min_free_gb: number
  sub_lang: string
  audio_lang: string
  acquisition_paused: boolean
  /**
   * Whether a finished show with no acceptable single may take a batch and
   * download only the wanted episode's file (spec §4.2 FR-A4, FR-A11). The
   * kill switch for it, and unlike `acquisition_paused` it *is* edited in the
   * rules form: it is a policy, not a button somebody flips while watching
   * downloads.
   */
  batch_fallback: boolean
  /**
   * On a finished show, a pack with at least this many times the best single's
   * seeders (and at least 4) is taken instead of the single (FR-A4, FR-A11):
   * 0..20, 0 = never prefer a pack.
   */
  batch_prefer_ratio: number
  /**
   * While true, the sweep of a pack's leftover (unselected) files only logs
   * what it would delete (FR-T1, M21).
   */
  batch_sweep_dry_run: boolean
  /** Days a ready episode's small offline copy may go unfetched before the sweep deletes it (FR-T7, M19). */
  offline_idle_days: number
  /** The most episodes one trip may take (FR-A12, M19): 1..50. */
  trip_max_episodes: number
  /** Days a trip's copies wait on the server for the device (FR-A12, FR-T7, M19). */
  trip_copy_days: number
  /** Fewest Nyaa seeders a pack needs before a trip prefers it to singles (FR-A12): 1..500. */
  trip_pack_min_seeders: number
  /** Fewer seeders than this on a fetch warns on the show (FR-A16, M20 T9): 0..100, 0 = never. */
  min_seeders_warn: number
}

export type SettingsKey = keyof SettingsValues

/** `GET /api/settings` and the answer to `PUT /api/settings`. */
export interface SettingsPayload {
  values: SettingsValues
  /** First-boot values, shown as hints and restored by "reset to default". */
  defaults: SettingsValues
  /**
   * The shows with a rule of their own (FR-A3). Typed from `lib/anime` rather
   * than declared again here: the show page carries the same shape for one
   * show, and the editor below writes for both.
   */
  overrides: RuleOverride[]
}

/**
 * The bounds `PUT /api/settings` validates against: `MAX_LOOK_AHEAD` = 10 and
 * `MAX_DAYS` = 365, both read by `arc/services/settings.py`. Note that this is
 * *not* `arc/services/retention/rules.py`'s own `MAX_DAYS` (3650), which is a
 * defensive clamp on a value already in the table rather than a limit on what
 * may be written.
 *
 * They become `min`/`max` on the inputs, so the browser refuses an
 * out-of-range value before a request is made; the server's 422 stays the
 * authority for everything a number field cannot express.
 */
export const NUMBER_BOUNDS: Record<
  | 'look_ahead_n'
  | 'look_ahead_slow'
  | 'slow_swarm_seeders'
  | 'slot_cap_k'
  | 'demand_max_open'
  | 'grace_days_g'
  | 'unwatched_days_d'
  | 'watched_grace_hours'
  | 'min_free_gb'
  | 'min_seeders_warn'
  | 'offline_idle_days'
  | 'trip_max_episodes'
  | 'trip_copy_days'
  | 'trip_pack_min_seeders'
  | 'batch_prefer_ratio',
  {
    min: number
    max: number
  }
> = {
  look_ahead_n: { min: 0, max: 10 },
  // Owner 2026-10-20: the slow window shares N's `MAX_LOOK_AHEAD`;
  // `MAX_SLOW_SWARM_SEEDERS` = 500, 0 is "no show is ever thinly seeded".
  look_ahead_slow: { min: 0, max: 10 },
  slow_swarm_seeders: { min: 0, max: 500 },
  // `MAX_SLOT_CAP` = 50. Fifty simultaneous shows is not a cap; past that the
  // honest setting is 0, which means no cap at all.
  slot_cap_k: { min: 0, max: 50 },
  // M21: `MAX_DEMAND_MAX_OPEN` = 20; 0 is no cap, like K.
  demand_max_open: { min: 0, max: 20 },
  grace_days_g: { min: 0, max: 365 },
  unwatched_days_d: { min: 0, max: 365 },
  // M20: `MAX_WATCHED_GRACE_HOURS` = 168, a week; 0 is "at the next hourly sweep".
  watched_grace_hours: { min: 0, max: 168 },
  // `MAX_MIN_FREE_GB` = 1000: a terabyte of reserve is a mistyped figure, not
  // a policy, and the reader clamps at the same number.
  min_free_gb: { min: 0, max: 1000 },
  // M20: `MAX_MIN_SEEDERS_WARN` = 100; 0 never warns.
  min_seeders_warn: { min: 0, max: 100 },
  // M19: at least a day each; a trip takes at most `TRIP_MAX_EPISODES_CEILING` = 50.
  offline_idle_days: { min: 1, max: 365 },
  trip_max_episodes: { min: 1, max: 50 },
  trip_copy_days: { min: 1, max: 365 },
  // Owner incident 2026-10-06: `TRIP_PACK_MIN_SEEDERS_CEILING` = 500.
  trip_pack_min_seeders: { min: 1, max: 500 },
  // Owner 2026-10-20: `MAX_BATCH_PREFER_RATIO` = 20; 0 never prefers a pack.
  batch_prefer_ratio: { min: 0, max: 20 },
}

/** "0–365", for a hint under the field that carries the same numbers. */
export function rangeLabel(key: keyof typeof NUMBER_BOUNDS): string {
  const { min, max } = NUMBER_BOUNDS[key]
  return `${String(min)}–${String(max)}`
}

/** What the ranker knows how to prefer (`arc/services/acquisition/rules.py`). */
export const RESOLUTIONS = ['2160p', '1080p', '720p', '480p'] as const

/* --- Wire shapes: jobs (FR-D3) ---------------------------------------- */

export type JobStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled'

export const JOB_STATUSES: readonly JobStatus[] = [
  'pending',
  'running',
  'done',
  'failed',
  'cancelled',
]

/** `GET /api/jobs` — the server's `JobOut`. */
export interface JobRow {
  id: number
  type: string
  payload: Record<string, unknown>
  status: JobStatus
  priority: number
  attempts: number
  max_attempts: number
  run_after: string
  locked_by: string | null
  locked_at: string | null
  last_error: string | null
  created_at: string
  started_at: string | null
  finished_at: string | null
  /** M22 (FR-D6): when an admin asked the worker to stop it, and who. */
  stop_requested_at: string | null
  stop_requested_by: number | null
  /** The asking admin's address; null when nobody asked or the account is gone. */
  stop_requested_by_email: string | null
  /**
   * Whether `POST /api/jobs/{id}/release` would accept it as the server
   * answered: its own `releasable` rule (running, and a stale heartbeat or a
   * stop unanswered for 60 s).
   */
  releasable: boolean
  /** When an unanswered stop opens Release; null when no stop is pending on a running job. */
  release_opens_at: string | null
}

/**
 * `GET /api/jobs/{id}` — the server's `JobDetailOut`: the row plus its run's
 * last log lines (≤ 50 lines, ≤ 4 KB; kept only for a run that did not end
 * `done` or that logged a warning). Never in the list.
 */
export interface JobDetail extends JobRow {
  log_tail: string | null
}

/** `GET /api/jobs/summary` — the strip above the table. */
export interface JobsSummary {
  by_status: Record<JobStatus, number>
  /** Queue depth per type; the only breakdown that says *what* is backed up. */
  by_type_pending: Record<string, number>
  worker: {
    heartbeat_at: string | null
    /** The server's own verdict, so "alive" means one thing in both halves. */
    alive: boolean
  }
  /** M22 (FR-D6): every paused job type, for the chip. */
  paused_types: string[]
}

/** How a running job of a type answers Stop (FR-D6 item 3). */
export type JobStopMode = 'interrupt' | 'never'

/**
 * `GET /api/jobs/types` — the server's `JobTypeOut`: one type's policy
 * (`arc/services/jobs/policy.py`) and its state. Every sentence in it is the
 * server's, and the tab shows them as they are rather than writing its own.
 */
export interface JobTypeInfo {
  type: string
  label: string
  group: string
  stop: JobStopMode
  /** For `never`: why Stop is refused (the 409's sentence). */
  stop_reason: string | null
  /** For `interrupt`: what a stop leaves behind, for the confirmation. */
  stop_cleanup: string | null
  pausable: boolean
  /** Shown before pausing: what stops happening while it is paused. */
  pause_warning: string | null
  /** For a type that may not be paused: why. */
  pause_refusal: string | null
  recurring: { priority: number; schedule: string } | null
  manual_enqueue: boolean
  /**
   * The release dialog's warning, for every type: the duplicate-run risk, and
   * for a `never` type first that the old run may finish its step outside Arc.
   */
  release_warning: string
  paused: boolean
  paused_at: string | null
  pending: number
  running: number
  last_run: { status: JobStatus; finished_at: string | null } | null
  /** From the worker's schedule file; null when unknown. */
  next_run_at: string | null
}

/**
 * `POST /api/jobs/recurring/{type}/run` — the server's `RecurringRunOut`.
 * 202 with both flags false for a new row; 200 with one of them when the sweep
 * was already waiting (made due now) or already running (left alone).
 */
export interface RecurringRun extends JobRow {
  already_queued: boolean
  already_running: boolean
}

/** What becomes of a released job (`POST /api/jobs/{id}/release`). */
export type ReleaseThen = 'requeue' | 'cancel'

/** What the jobs table is currently asking for. `'all'` means "do not filter". */
export interface JobFilter {
  status: JobStatus | 'all'
  /** A job type, or the literal `'all'`. Not a union: the registry is open. */
  type: string
  offset: number
  /**
   * M22 (FR-D6 item 8): only running jobs with a stop pending, or holding
   * their lock for 30 minutes while the worker's heartbeat is stale.
   */
  stuck: boolean
}

/** One screen of jobs. Deliberately small: this is a diagnostic, not a log. */
export const JOBS_PAGE_SIZE = 50

/**
 * How often the jobs tab re-asks while it is open. A job moves on the worker's
 * clock, not the admin's, so the only way to watch one is to poll; fifteen
 * seconds is what the show page already uses for acquisition (FR-A7).
 */
export const JOBS_REFETCH_MS = 15_000

/* --- Wire shapes: storage (FR-D3, FR-T4) ------------------------------ */

/** A filesystem's three numbers, in bytes. */
export interface DiskUsage {
  total: number
  used: number
  free: number
}

/** `GET /api/retention/disk`. */
export interface RetentionDisk {
  data_dir: DiskUsage
  retained: {
    sources: number
    renditions: number
    total: number
  }
  episodes_retained: number
  /**
   * Every pinned show and what its retained episodes hold, largest first
   * (FR-T8, M20). Optional on the wire so a payload from before M20 parses.
   */
  pinned?: PinnedShow[]
}

/** One pinned show on the disk view (`PinnedShowOut`, FR-T8). */
export interface PinnedShow {
  anime_id: number
  anime_title: string
  /** How many users have pinned it. */
  users: number
  /** Retained episodes of the show. */
  episodes: number
  /** Source, rendition and offline copy bytes of those episodes. */
  bytes: number
}

/** One episode the next sweep would delete (`RetentionItemOut`). */
export interface RetentionItem {
  episode_id: number
  anime_id: number
  anime_title: string
  number: number
  state: string
  /** The sentence the sweep will log: which rule applied, and when G ran out. */
  reason: string
  bytes: number
  rendition_dir: string | null
  source_dir: string | null
  /**
   * qBittorrent hashes that would be removed with their data. Always empty for
   * a batch-backed episode (FR-A11): a pack's row belongs to no episode, and
   * deleting it by hash with its files would take other episodes' bytes.
   */
  torrents: string[]
  /**
   * How many `torrent_files` claims the deletion would give back — 1 for an
   * episode a pack is holding, 0 for everything else (FR-A11). The pack and the
   * row both survive; what is released is the claim, which is what stops the
   * file being fetched again for another episode. Optional on the wire so a
   * cached payload from before batches still parses.
   */
  torrent_files?: number
  /**
   * In `held` only: what keeps this episode past its grace (pinned, part-way
   * through, played recently, its copy being downloaded). M20.
   */
  hold?: string | null
}

/** `GET /api/retention/preview` — the sweep's own rule, with no deletion. */
export interface RetentionPreview {
  /** `RETENTION_DRY_RUN`: the sweep will report this list and delete none. */
  dry_run: boolean
  episodes: RetentionItem[]
  bytes: number
  /** Past their grace but kept by a hold (M20). Optional for older payloads. */
  held?: RetentionItem[]
  /**
   * What the floor eviction would then take, least recently watched first
   * (FR-T6, M20): non-empty only while free space is under the floor.
   */
  floor?: RetentionItem[]
  /** The two graces the reasons are written in (FR-T1, FR-T5). */
  watched_grace_hours?: number
  grace_days?: number
  /**
   * Files under `downloads/batch/<hash>/` no episode claims any more (FR-T1's
   * leftover sweep, M21), and their bytes. Optional for older payloads.
   */
  leftover_files?: LeftoverFile[]
  leftover_bytes?: number
  /**
   * Whether the sweep only logs the leftovers: `batch_sweep_dry_run` or
   * `RETENTION_DRY_RUN` (the effective state).
   */
  batch_sweep_dry_run?: boolean
  /** False when qBittorrent could not be asked (the list is then empty). */
  leftover_checked?: boolean
}

/** One leftover pack file the next sweep would delete (M21). */
export interface LeftoverFile {
  path: string
  /** Bytes allocated on the disk: what deleting it frees. */
  bytes: number
  torrent_id: number
  reason: string
}

/* --- Wire shapes: offline catalogue (M15.5) --------------------------- */

/** One row of `offline_imports` (`OfflineSourceOut`). */
export interface OfflineSource {
  /** `"manami"` or `"fribb"`. Anything else is a source Arc has no words for. */
  source: string
  /**
   * manami's release tag, or the `ETag`/`Last-Modified` Fribb's file was served
   * with. Null when the last import could not determine one.
   */
  version: string | null
  imported_at: string
  rows: number
  checksum: string | null
}

/** `GET /api/catalogue/offline` — what the weekly import has loaded. */
export interface OfflineCatalogue {
  /** Newest first; empty on a deployment where the import has never run. */
  sources: OfflineSource[]
  /** manami's alone: never imported, or older than the staleness window. */
  stale: boolean
  anime_rows: number
  id_rows: number
}

/* --- Wire shapes: acquisition (FR-D3) --------------------------------- */

/** One live want (`WantOut`), with enough context to read the row. */
export interface WantRow {
  user_id: number
  user_email: string | null
  episode_id: number
  episode_number: number
  anime_id: number
  anime_title: string
  state: string
  unavailable_reason: string | null
}

/** One torrent as qBittorrent reports it, with Arc's episode attached. */
export interface QbitTorrent {
  hash: string
  name: string
  state: string
  /** 0–1, as qBittorrent gives it. */
  progress: number
  /**
   * Bytes of the torrent's **selected** files, which is what qBittorrent means
   * by `size` — so a pack reports what Arc asked for, not its payload (FR-A11).
   */
  size: number
  dlspeed: number
  upspeed: number
  /** Null for a torrent Arc has no row for, and for every batch (FR-A11). */
  episode_id: number | null
  /** `"single"` or `"batch"` from Arc's row; null when there is no row. */
  kind?: string | null
  /**
   * The sum of the files Arc asked for, recorded at pick time — set for a
   * batch, null for a single. The pack's total is deliberately never sent.
   */
  wanted_bytes?: number | null
}

/**
 * `GET /api/acquisition/qbit`. Unreachable is an answer, not an error: the
 * client renders `error` in place of the table rather than the page failing,
 * because "qBittorrent is down" is exactly what an admin came here to learn.
 */
export interface QbitStatus {
  reachable: boolean
  version: string | null
  error: string | null
  torrents: QbitTorrent[]
}

/** `POST /api/acquisition/{pause,resume}` — the flag as it now stands. */
export interface PauseResult {
  paused: boolean
}

/* --- Tabs ------------------------------------------------------------- */

/** The five tabs, in the order they are shown; `?tab=` holds one of them. */
export const ADMIN_TABS = ['users', 'rules', 'jobs', 'storage', 'acquisition'] as const

export type AdminTab = (typeof ADMIN_TABS)[number]

export const ADMIN_TAB_LABELS: Record<AdminTab, string> = {
  users: 'Users',
  rules: 'Rules',
  jobs: 'Jobs',
  storage: 'Storage',
  acquisition: 'Acquisition',
}

/**
 * `?tab=` as one of the five. Anything else — a typo, an old link, no value at
 * all — reads as the first tab: a mistyped query string should show the page,
 * not a blank one.
 */
export function adminTabFrom(raw: string | null): AdminTab {
  return ADMIN_TABS.find((tab) => tab === raw) ?? 'users'
}

/* --- Query keys ------------------------------------------------------- */

export const ADMIN_QUERY_KEY = 'admin'

export const adminUsersQueryKey = [ADMIN_QUERY_KEY, 'users'] as const
export const adminInvitesQueryKey = [ADMIN_QUERY_KEY, 'invites'] as const
export const adminSettingsQueryKey = [ADMIN_QUERY_KEY, 'settings'] as const
/** Prefix over both the listing and the summary, so one invalidate does both. */
export const adminJobsQueryKey = [ADMIN_QUERY_KEY, 'jobs'] as const
export const adminJobsSummaryQueryKey = [...adminJobsQueryKey, 'summary'] as const
export const adminDiskQueryKey = [ADMIN_QUERY_KEY, 'disk'] as const
export const adminPreviewQueryKey = [ADMIN_QUERY_KEY, 'preview'] as const
export const adminOfflineQueryKey = [ADMIN_QUERY_KEY, 'offline'] as const
export const adminWantsQueryKey = [ADMIN_QUERY_KEY, 'wants'] as const
export const adminQbitQueryKey = [ADMIN_QUERY_KEY, 'qbit'] as const
export const adminEmailQueryKey = [ADMIN_QUERY_KEY, 'email'] as const

export const adminJobTypesQueryKey = [...adminJobsQueryKey, 'types'] as const

export function adminJobsListQueryKey(filter: JobFilter): readonly unknown[] {
  return [...adminJobsQueryKey, 'list', filter.status, filter.type, filter.stuck, filter.offset]
}

export function adminJobDetailQueryKey(id: number): readonly unknown[] {
  return [...adminJobsQueryKey, 'detail', id]
}

/* --- Words ------------------------------------------------------------ */

/** The 409 the server answers when an admin aims at their own account. */
export const NO_SELF_DEACTIVATE = 'you cannot deactivate your own account'
export const NO_SELF_DEMOTE = 'you cannot change your own role'
export const LAST_ADMIN = 'at least one active admin is required'

/**
 * What to say when an admin action fails.
 *
 * The server's `detail` is preferred wherever it exists, because on this page
 * it is written for exactly this reader — "at least one active admin is
 * required" says more than any sentence invented here could. Only the statuses
 * that have no useful detail get words of their own.
 */
export function adminErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return 'Could not reach the server. Try again.'

  const detail = errorDetail(error)
  switch (error.status) {
    case 401:
      return 'Your session expired. Sign in again.'
    case 403:
      return 'That needs an administrator account.'
    case 404:
      return detail ?? 'That is no longer there. Refresh to see the current state.'
    case 409:
      return detail ?? 'That cannot be done right now.'
    case 422:
      return detail ?? 'Some of those values were rejected. Check the fields below.'
    case 502:
    case 503:
      return detail ?? 'A service Arc depends on is not answering. Try again in a moment.'
    default:
      return 'Something went wrong. Try again.'
  }
}

/**
 * A 422's per-field messages, keyed by field name.
 *
 * Two shapes are accepted because two are possible: FastAPI's own validation
 * error (`detail` is a list of `{loc, msg}`, where `loc` is `["body", "field"]`)
 * and a hand-written `detail` object mapping field to sentence. Anything else —
 * a plain string detail, a 500's HTML — yields no field errors, and the caller
 * falls back to `adminErrorMessage`.
 */
export function settingsFieldErrors(error: unknown): Record<string, string> {
  if (!(error instanceof ApiError) || error.status !== 422) return {}

  const body: unknown = error.body
  if (typeof body !== 'object' || body === null || !('detail' in body)) return {}
  const detail: unknown = body.detail

  const errors: Record<string, string> = {}

  if (Array.isArray(detail)) {
    for (const entry of detail as readonly unknown[]) {
      if (typeof entry !== 'object' || entry === null) continue
      const loc: unknown = 'loc' in entry ? entry.loc : null
      const msg: unknown = 'msg' in entry ? entry.msg : null
      if (typeof msg !== 'string') continue
      // The last string segment names the field; "body" and the array indices
      // in between are routing, not something to show a person.
      const field = stringParts(loc)
        .filter((part) => part !== 'body')
        .pop()
      if (field !== undefined) errors[field] = msg
    }
    return errors
  }

  if (typeof detail === 'object' && detail !== null) {
    for (const [field, message] of Object.entries(detail as Record<string, unknown>)) {
      if (typeof message === 'string') errors[field] = message
    }
  }
  return errors
}

/** The string members of something that may or may not be a list. */
function stringParts(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const parts: string[] = []
  for (const part of value as readonly unknown[]) {
    if (typeof part === 'string') parts.push(part)
  }
  return parts
}

/* --- Rules arithmetic ------------------------------------------------- */

function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => item === b[index])
  }
  return a === b
}

/**
 * Only what the admin actually changed.
 *
 * The rules form is bound to the whole object, but a PUT that sends every key
 * would overwrite a value another admin changed in the meantime with whatever
 * this form was loaded with. Sending the differences alone makes two admins
 * editing different fields a non-event.
 */
export function changedSettings(
  edited: SettingsValues,
  loaded: SettingsValues,
): Partial<SettingsValues> {
  const changed: Partial<SettingsValues> = {}
  for (const key of Object.keys(loaded) as SettingsKey[]) {
    if (!sameValue(edited[key], loaded[key])) {
      // Each key is assigned from its own value, so the union stays sound.
      Object.assign(changed, { [key]: edited[key] })
    }
  }
  return changed
}

/** How a default reads under a field. Arrays and nulls both need words. */
export function defaultLabel(value: SettingsValues[SettingsKey]): string {
  if (Array.isArray(value)) return value.length === 0 ? 'none' : value.join(', ')
  if (value === null || value === '') return 'none'
  if (typeof value === 'boolean') return value ? 'on' : 'off'
  return String(value)
}

/* --- Per-show overrides (FR-A3, M16) ---------------------------------- */

/**
 * The groups field is one comma-separated text box, on both screens.
 *
 * The admin page's *global* list is built pill by pill, because its order is
 * the ranking and moving an entry matters. An override is typically one group
 * — "this show, from ASW" — and a box you can type into and paste into beats
 * three clicks for that. Parsed the way the server validates it: trimmed,
 * blanks dropped, de-duplicated case-insensitively with the first spelling
 * kept, because `group_rank` compares that way and a second spelling would be
 * an unreachable entry in a ranked list.
 */
export function parseGroups(text: string): string[] {
  const groups: string[] = []
  const seen = new Set<string>()
  for (const part of text.split(',')) {
    const group = part.trim()
    if (group === '') continue
    const folded = group.toLocaleLowerCase()
    if (seen.has(folded)) continue
    seen.add(folded)
    groups.push(group)
  }
  return groups
}

/** The stored list back in the box: what was saved, as it was saved. */
export function formatGroups(groups: string[] | null): string {
  return groups === null ? '' : groups.join(', ')
}

/**
 * The one-line summary beside the show page's control — "SubsPlease · 720p".
 *
 * Null when there is nothing to say, which includes a row that names neither
 * field: such a row can only be hand-written, and the honest summary of it is
 * silence plus the Clear button that takes it away.
 */
export function overrideSummary(override: RuleOverride | null | undefined): string | null {
  if (override === null || override === undefined) return null
  const parts: string[] = []
  if (override.preferred_groups !== null && override.preferred_groups.length > 0) {
    parts.push(override.preferred_groups.join(', '))
  }
  if (override.resolution !== null) parts.push(override.resolution)
  return parts.length === 0 ? null : parts.join(' · ')
}

/** The route both screens write to (`arc/api/settings.py`). */
export function overridePath(animeId: number): string {
  return `/api/settings/overrides/${String(animeId)}`
}

/* --- Formatting ------------------------------------------------------- */

/**
 * The date part of a timestamp, as the server sent it.
 *
 * Deliberately not localised: "2026-09-01" is unambiguous in every locale, an
 * account's creation date is never read to the minute, and a relative form
 * ("11 months ago") is the wrong answer for a column people scan for order.
 */
export function isoDate(iso: string | null): string {
  if (iso === null) return '—'
  const at = Date.parse(iso)
  if (Number.isNaN(at)) return iso
  return iso.slice(0, 10)
}

/** "62%" from a 0–1 fraction; a nonsense number reads as 0. */
export function formatPercent(fraction: number): string {
  if (!Number.isFinite(fraction)) return '0%'
  return `${String(Math.round(Math.min(1, Math.max(0, fraction)) * 100))}%`
}

/** How full the data disk is, 0–1. An empty or unknown disk reads as 0. */
export function usedFraction(disk: DiskUsage): number {
  if (!Number.isFinite(disk.total) || disk.total <= 0) return 0
  return Math.min(1, Math.max(0, disk.used / disk.total))
}

/** "41,537" — a row count is read for its magnitude, and a bare 41537 is not. */
export function formatCount(rows: number): string {
  if (!Number.isFinite(rows)) return '0'
  return Math.round(rows).toLocaleString()
}

/** What an offline source is, in the words an admin would use for it. */
export function offlineSourceLabel(source: string): string {
  if (source === 'manami') return 'Anime database (manami)'
  if (source === 'fribb') return 'Id map (Fribb)'
  return source
}

/**
 * manami ships a dated release tag, which is the answer on its own. Fribb
 * ships whatever `ETag` its host felt like — a 40-character sha — and only its
 * first few characters are ever compared by eye, so the rest is noise.
 */
export function offlineVersionLabel(version: string | null): string {
  const tag = version === null ? '' : version.trim()
  if (tag === '') return 'unknown version'
  return tag.length > 12 ? tag.slice(0, 12) : tag
}

/** "3/5" — attempts against the ceiling, which is what decides a retry. */
export function attemptsLabel(job: JobRow): string {
  return `${String(job.attempts)}/${String(job.max_attempts)}`
}

/** Retry is for work that has stopped and did not finish (server: 409 else). */
export function canRetry(job: JobRow): boolean {
  return job.status === 'failed' || job.status === 'cancelled'
}

/** Cancel is for work that has not started; a running job is stopped instead. */
export function canCancel(job: JobRow): boolean {
  return job.status === 'pending'
}

/** Run now makes a waiting job due at once (server: 409 for any other status). */
export function canRunNow(job: JobRow): boolean {
  return job.status === 'pending'
}

/** Stop is for a running job; a pending one is cancelled instead. */
export function canStop(job: JobRow): boolean {
  return job.status === 'running'
}

/**
 * The server's `RELEASE_LATER`, which it adds to a refused stop's 409. Said
 * *before* the press as well, so Stop on a type that is never interrupted
 * explains what pressing it is for: it starts the release clock.
 */
export const RELEASE_LATER = 'You may release it if it has not finished in 60 s.'

/** The server's `TYPE_PAUSED`, said beside a Run now that it would refuse. */
export function typePausedReason(type: string): string {
  return `${type} is paused; unpause it to run this job.`
}

/**
 * Whether Release is open for a job. The rule is the server's alone: the row's
 * `releasable` as it answered, or — so a row waiting on its 60 s opens on time
 * rather than at the next poll — the moment the server named in
 * `release_opens_at` has passed. The server checks again, so a clock that
 * disagrees costs a 409 that is shown, never a wrong release.
 */
export function isReleasable(job: JobRow, now: number = Date.now()): boolean {
  if (job.status !== 'running') return false
  if (job.releasable) return true
  const opens = releaseOpensAt(job)
  return opens !== null && opens <= now
}

/** The server's `release_opens_at` in milliseconds, or null. */
export function releaseOpensAt(job: JobRow): number | null {
  if (job.release_opens_at === null) return null
  const opens = Date.parse(job.release_opens_at)
  return Number.isNaN(opens) ? null : opens
}

/** The types whose policy names a schedule, in the server's order. */
export function recurringTypes(types: readonly JobTypeInfo[]): JobTypeInfo[] {
  return types.filter((info) => info.recurring !== null)
}

/** Types grouped as the server lists them (Acquisition, Media, …), order kept. */
export function groupJobTypes(types: readonly JobTypeInfo[]): [string, JobTypeInfo[]][] {
  const groups = new Map<string, JobTypeInfo[]>()
  for (const info of types) {
    const members = groups.get(info.group)
    if (members === undefined) groups.set(info.group, [info])
    else members.push(info)
  }
  return [...groups.entries()]
}

/** What a recurring Run now did, in the words the panel shows. */
export function recurringRunMessage(run: RecurringRun): string {
  const id = `#${String(run.id)}`
  if (run.already_running) return `Already running as job ${id}; nothing new was queued.`
  if (run.already_queued) return `Already waiting as job ${id}; it is now due at once.`
  return `Queued as job ${id}; it runs next.`
}

/** A payload as the server sent it, indented for reading. */
export function prettyPayload(payload: Record<string, unknown>): string {
  return JSON.stringify(payload, null, 2)
}

/* --- Queries ---------------------------------------------------------- */

/**
 * Every list on this page is small, admin-only, and changed by the admin
 * looking at it, so they share one shape: no retry (a failed load offers a
 * button instead of a storm) and no automatic refetch beyond the default.
 */
function useAdminQuery<T>(key: readonly unknown[], path: string): UseQueryResult<T, Error> {
  return useQuery<T, Error>({
    queryKey: key,
    queryFn: () => apiFetch<T>(path),
    retry: false,
  })
}

/** `GET /api/users` (FR-D1). */
export function useAdminUsers(): UseQueryResult<AdminAccount[], Error> {
  return useAdminQuery<AdminAccount[]>(adminUsersQueryKey, '/api/users')
}

/** `GET /api/invites` (FR-D1). Open, used and expired, newest first. */
export function useInvites(): UseQueryResult<InviteRow[], Error> {
  return useAdminQuery<InviteRow[]>(adminInvitesQueryKey, '/api/invites')
}

/** `GET /api/settings` (FR-D2, FR-T5): the values, their defaults, overrides. */
export function useSettings(): UseQueryResult<SettingsPayload, Error> {
  return useAdminQuery<SettingsPayload>(adminSettingsQueryKey, '/api/settings')
}

/**
 * `GET /api/jobs/summary` — polled with the table it sits above. The Admin
 * header reads it on every tab for the paused-types chip, at the slower
 * `HEADER_REFETCH_MS`; the two observers share one cache entry, so on the
 * Jobs tab the faster poll is the one that matters.
 */
export function useJobsSummary(
  refetchInterval: number = JOBS_REFETCH_MS,
): UseQueryResult<JobsSummary, Error> {
  return useQuery<JobsSummary, Error>({
    queryKey: adminJobsSummaryQueryKey,
    queryFn: () => apiFetch<JobsSummary>('/api/jobs/summary'),
    retry: false,
    refetchInterval,
  })
}

/** How often the Admin header re-asks for paused types off the Jobs tab: a minute. */
export const HEADER_REFETCH_MS = 60_000

/**
 * The job types' labels for the header chip, asked only while something is
 * paused and never polled here (the Jobs tab polls the same entry).
 */
export function useJobTypeLabels(enabled: boolean): Map<string, JobTypeInfo> {
  const types = useQuery<JobTypeInfo[], Error>({
    queryKey: adminJobTypesQueryKey,
    queryFn: () => apiFetch<JobTypeInfo[]>('/api/jobs/types'),
    retry: false,
    enabled,
    staleTime: JOBS_REFETCH_MS,
  })
  return new Map((types.data ?? []).map((info) => [info.type, info]))
}

/** The query string for one filter. Ordered, so a test can name the URL. */
export function jobsPath(filter: JobFilter): string {
  const params = new URLSearchParams()
  if (filter.status !== 'all') params.set('status', filter.status)
  if (filter.type !== 'all') params.set('type', filter.type)
  if (filter.stuck) params.set('stuck', '1')
  params.set('limit', String(JOBS_PAGE_SIZE))
  params.set('offset', String(filter.offset))
  return `/api/jobs?${params.toString()}`
}

/**
 * One filtered page of the queue.
 *
 * `keepPreviousData` so changing a filter or stepping a page does not blank
 * the table under the control that did it — and, more to the point, so the
 * fifteen-second poll never flashes an empty table between requests.
 */
export function useJobs(filter: JobFilter): UseQueryResult<JobRow[], Error> {
  return useQuery<JobRow[], Error>({
    queryKey: adminJobsListQueryKey(filter),
    queryFn: () => apiFetch<JobRow[]>(jobsPath(filter)),
    retry: false,
    placeholderData: keepPreviousData,
    refetchInterval: JOBS_REFETCH_MS,
  })
}

/**
 * `GET /api/jobs/types` (FR-D6): every type's policy, pause, counts and last
 * and next run. Polled with the table: a pause another admin made, or a
 * sweep's last run, moves on the same clock as the queue.
 */
export function useJobTypes(): UseQueryResult<JobTypeInfo[], Error> {
  return useQuery<JobTypeInfo[], Error>({
    queryKey: adminJobTypesQueryKey,
    queryFn: () => apiFetch<JobTypeInfo[]>('/api/jobs/types'),
    retry: false,
    refetchInterval: JOBS_REFETCH_MS,
  })
}

/** `GET /api/jobs/{id}` for the detail drawer; idle while no job is open. */
export function useJobDetail(id: number | null): UseQueryResult<JobDetail, Error> {
  return useQuery<JobDetail, Error>({
    queryKey: adminJobDetailQueryKey(id ?? 0),
    queryFn: () => apiFetch<JobDetail>(`/api/jobs/${String(id ?? 0)}`),
    enabled: id !== null,
    retry: false,
    refetchInterval: JOBS_REFETCH_MS,
  })
}

/** `GET /api/admin/email` (FR-E1, FR-E3): configured or not, and how. */
export function useEmailStatus(): UseQueryResult<EmailStatus, Error> {
  return useAdminQuery<EmailStatus>(adminEmailQueryKey, '/api/admin/email')
}

/** `GET /api/retention/disk` (FR-D3, FR-T4). */
export function useRetentionDisk(): UseQueryResult<RetentionDisk, Error> {
  return useAdminQuery<RetentionDisk>(adminDiskQueryKey, '/api/retention/disk')
}

/** `GET /api/retention/preview` — what the next sweep would delete, and why. */
export function useRetentionPreview(): UseQueryResult<RetentionPreview, Error> {
  return useAdminQuery<RetentionPreview>(adminPreviewQueryKey, '/api/retention/preview')
}

/**
 * `GET /api/catalogue/offline` (M15.5).
 *
 * The import is invisible when it works, so the tab asks for it every time it
 * opens rather than caching a version that may be two missed Mondays old.
 */
export function useOfflineCatalogue(): UseQueryResult<OfflineCatalogue, Error> {
  return useAdminQuery<OfflineCatalogue>(adminOfflineQueryKey, '/api/catalogue/offline')
}

/** `GET /api/acquisition/wants` — the whole want table (FR-A2). */
export function useWants(): UseQueryResult<WantRow[], Error> {
  return useAdminQuery<WantRow[]>(adminWantsQueryKey, '/api/acquisition/wants')
}

/** `GET /api/acquisition/qbit` — reachable or not, and what it is holding. */
export function useQbit(): UseQueryResult<QbitStatus, Error> {
  return useAdminQuery<QbitStatus>(adminQbitQueryKey, '/api/acquisition/qbit')
}

/** The acquisition counts, re-exported here so the tab has one import. */
export { useAcquisitionStatus } from '@/lib/acquisition'
export type { AcquisitionStatus }

/* --- Mutations -------------------------------------------------------- */

/** Deactivate, reactivate, promote or demote one account (FR-D1). */
export function useUpdateUser(): UseMutationResult<
  AdminAccount,
  Error,
  { id: number; patch: UserPatch }
> {
  const client = useQueryClient()

  return useMutation<AdminAccount, Error, { id: number; patch: UserPatch }>({
    mutationFn: ({ id, patch }) =>
      apiFetch<AdminAccount>(`/api/users/${String(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: adminUsersQueryKey })
    },
  })
}

/**
 * Issue an invite link (FR-D1). The result is kept by the caller rather than
 * in the cache: it holds the one-time token, and a token that survives in a
 * query cache is a token that comes back when the page is revisited.
 */
export function useCreateInvite(): UseMutationResult<InviteCreated, Error, InviteCreate> {
  const client = useQueryClient()

  return useMutation<InviteCreated, Error, InviteCreate>({
    mutationFn: (body) =>
      apiFetch<InviteCreated>('/api/invites', { method: 'POST', body: JSON.stringify(body) }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: adminInvitesQueryKey })
    },
  })
}

/**
 * `POST /api/users/{id}/password-reset` (FR-E3). The answer is kept by the
 * dialog that asked and nowhere else — never `setQueryData`, never logged —
 * because a copied link carries the one-time token. `gcTime: 0` so the
 * mutation's own cache entry is dropped as soon as the dialog unmounts.
 */
export function useCreatePasswordReset(): UseMutationResult<
  PasswordResetCreated,
  Error,
  { id: number; body: PasswordResetCreate }
> {
  const client = useQueryClient()

  return useMutation<PasswordResetCreated, Error, { id: number; body: PasswordResetCreate }>({
    mutationFn: ({ id, body }) =>
      apiFetch<PasswordResetCreated>(`/api/users/${String(id)}/password-reset`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    gcTime: 0,
    onSettled: () => {
      // "Last reset sent" moves when the job sends; the list is cheap.
      void client.invalidateQueries({ queryKey: adminUsersQueryKey })
    },
  })
}

/** `POST /api/admin/email/test`: 202 with the job, 409 when email is not configured. */
export function useSendTestEmail(): UseMutationResult<EmailTestQueued, Error, void> {
  const client = useQueryClient()

  return useMutation<EmailTestQueued, Error, void>({
    mutationFn: () => apiFetch<EmailTestQueued>('/api/admin/email/test', { method: 'POST' }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: adminJobsQueryKey })
    },
  })
}

/** Revoke an invite. The row survives and reads as expired from then on. */
export function useDeleteInvite(): UseMutationResult<void, Error, number> {
  const client = useQueryClient()

  return useMutation<void, Error, number>({
    mutationFn: (id) => apiFetch<void>(`/api/invites/${String(id)}`, { method: 'DELETE' }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: adminInvitesQueryKey })
    },
  })
}

/**
 * Write the changed rules (FR-D2, FR-T5).
 *
 * The answer is the whole payload, so it is written straight into the cache:
 * the form rebinds to what the server now holds rather than to what was typed,
 * which is the difference between "saved" and "probably saved". Acquisition
 * status is invalidated with it because `acquisition_paused` lives in the same
 * table and the sidebar note reads it.
 */
export function useSaveSettings(): UseMutationResult<
  SettingsPayload,
  Error,
  Partial<SettingsValues>
> {
  const client = useQueryClient()

  return useMutation<SettingsPayload, Error, Partial<SettingsValues>>({
    mutationFn: (patch) =>
      apiFetch<SettingsPayload>('/api/settings', { method: 'PUT', body: JSON.stringify(patch) }),
    onSuccess: (payload) => {
      client.setQueryData(adminSettingsQueryKey, payload)
      void client.invalidateQueries({ queryKey: acquisitionStatusQueryKey })
    },
  })
}

export interface OverrideInput {
  animeId: number
  /** Null is "use the global list", not "no groups at all". */
  preferred_groups: string[] | null
  resolution: string | null
}

/**
 * Write one show's override (FR-A3), or remove it by naming neither field.
 *
 * Both caches that can show it are invalidated: the rules table lists every
 * override, and the show page carries its own on the detail payload, so a save
 * from either screen has to reach the other — the whole point of there being
 * one row behind both. The answer is `null` when the write removed the row.
 */
export function useSaveOverride(): UseMutationResult<RuleOverride | null, Error, OverrideInput> {
  const client = useQueryClient()

  return useMutation<RuleOverride | null, Error, OverrideInput>({
    mutationFn: ({ animeId, preferred_groups, resolution }) =>
      apiFetch<RuleOverride | null>(overridePath(animeId), {
        method: 'PUT',
        body: JSON.stringify({ preferred_groups, resolution }),
      }),
    onSuccess: (_override, { animeId }) => {
      void client.invalidateQueries({ queryKey: adminSettingsQueryKey })
      void client.invalidateQueries({ queryKey: animeQueryKey(animeId) })
    },
  })
}

/** Put one show back on the global rules. 204, and 204 again. */
export function useRemoveOverride(): UseMutationResult<null, Error, number> {
  const client = useQueryClient()

  return useMutation<null, Error, number>({
    mutationFn: (animeId) => apiFetch<null>(overridePath(animeId), { method: 'DELETE' }),
    onSuccess: (_result, animeId) => {
      void client.invalidateQueries({ queryKey: adminSettingsQueryKey })
      void client.invalidateQueries({ queryKey: animeQueryKey(animeId) })
    },
  })
}

/** Both job actions answer with the row, and both move the summary counts. */
function useJobAction(action: 'retry' | 'cancel'): UseMutationResult<JobRow, Error, number> {
  const client = useQueryClient()

  return useMutation<JobRow, Error, number>({
    mutationFn: (id) => apiFetch<JobRow>(`/api/jobs/${String(id)}/${action}`, { method: 'POST' }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: adminJobsQueryKey })
    },
  })
}

/** Put a failed or cancelled job back in the queue. 409 when it is neither. */
export function useRetryJob(): UseMutationResult<JobRow, Error, number> {
  return useJobAction('retry')
}

/** Stop a pending job from ever running. 409 once it has started. */
export function useCancelJob(): UseMutationResult<JobRow, Error, number> {
  return useJobAction('cancel')
}

/**
 * Every FR-D6 control changes what the queue, the type table and an open
 * detail say, and all three sit under `adminJobsQueryKey`, so one invalidate
 * after the request settles — success or a 409 alike, since a 409 usually
 * means the row moved — refetches all of them. Nothing is patched
 * optimistically: the server decides each of these against state the page
 * may not have yet (a claim, a pause, a heartbeat).
 */
function useJobsMutation<TData, TVariables>(
  request: (variables: TVariables) => Promise<TData>,
): UseMutationResult<TData, Error, TVariables> {
  const client = useQueryClient()
  return useMutation<TData, Error, TVariables>({
    mutationFn: request,
    onSettled: () => {
      void client.invalidateQueries({ queryKey: adminJobsQueryKey })
    },
  })
}

/**
 * `POST /api/jobs/{id}/stop`: a pending job is cancelled (200, the row says
 * `cancelled`), a running interruptible one is asked to stop (202, the row
 * still says `running` with `stop_requested_at` set). A running job of a type
 * that is never interrupted is a 409 with the reason — and the request is
 * kept, which is what opens Release 60 s later.
 */
export function useStopJob(): UseMutationResult<JobRow, Error, number> {
  return useJobsMutation((id: number) =>
    apiFetch<JobRow>(`/api/jobs/${String(id)}/stop`, { method: 'POST' }),
  )
}

/** `POST /api/jobs/{id}/release {then}`: 409 unless the server finds it releasable. */
export function useReleaseJob(): UseMutationResult<
  JobRow,
  Error,
  { id: number; then: ReleaseThen }
> {
  return useJobsMutation(({ id, then }: { id: number; then: ReleaseThen }) =>
    apiFetch<JobRow>(`/api/jobs/${String(id)}/release`, {
      method: 'POST',
      body: JSON.stringify({ then }),
    }),
  )
}

/** `POST /api/jobs/{id}/run-now`: 409 when not pending or its type is paused. */
export function useRunJobNow(): UseMutationResult<JobRow, Error, number> {
  return useJobsMutation((id: number) =>
    apiFetch<JobRow>(`/api/jobs/${String(id)}/run-now`, { method: 'POST' }),
  )
}

/** `POST /api/jobs/recurring/{type}/run`: 202 new, 200 already queued or running. */
export function useRunRecurring(): UseMutationResult<RecurringRun, Error, string> {
  return useJobsMutation((type: string) =>
    apiFetch<RecurringRun>(`/api/jobs/recurring/${encodeURIComponent(type)}/run`, {
      method: 'POST',
    }),
  )
}

/** `PUT` / `DELETE /api/jobs/types/{type}/pause` — 204 either way, idempotent. */
export function useSetTypePaused(): UseMutationResult<
  null,
  Error,
  { type: string; paused: boolean }
> {
  return useJobsMutation(({ type, paused }: { type: string; paused: boolean }) =>
    apiFetch<null>(`/api/jobs/types/${encodeURIComponent(type)}/pause`, {
      method: paused ? 'PUT' : 'DELETE',
    }),
  )
}

/**
 * Everything under Storage queues a job and changes what the sweep would do
 * next, so all three invalidate the same four things. The anime tree goes with
 * them: a show page left open must not go on claiming a state that a deletion
 * has just reset (FR-T3).
 */
function useStorageAction(path: (id: number) => string): UseMutationResult<JobRow, Error, number> {
  const client = useQueryClient()

  return useMutation<JobRow, Error, number>({
    mutationFn: (id) => apiFetch<JobRow>(path(id), { method: 'POST' }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: adminJobsQueryKey })
      void client.invalidateQueries({ queryKey: adminPreviewQueryKey })
      void client.invalidateQueries({ queryKey: adminDiskQueryKey })
      void client.invalidateQueries({ queryKey: [ANIME_QUERY_KEY] })
    },
  })
}

/** Run the hourly sweep now (FR-T4). The same job, under the same dedupe key. */
export function useRunSweep(): UseMutationResult<JobRow, Error, void> {
  const client = useQueryClient()

  return useMutation<JobRow, Error, void>({
    mutationFn: () => apiFetch<JobRow>('/api/retention/sweep', { method: 'POST' }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: adminJobsQueryKey })
      void client.invalidateQueries({ queryKey: adminPreviewQueryKey })
      void client.invalidateQueries({ queryKey: adminDiskQueryKey })
      void client.invalidateQueries({ queryKey: [ANIME_QUERY_KEY] })
    },
  })
}

/** Delete one episode's files now, grace period or not (FR-T4). */
export function useDeleteEpisodeFiles(): UseMutationResult<JobRow, Error, number> {
  return useStorageAction((id) => `/api/episodes/${String(id)}/delete-files`)
}

/** Queue a fresh Nyaa search for one episode — FR-T4's "or re-fetch". */
export function useRefetchEpisode(): UseMutationResult<JobRow, Error, number> {
  return useStorageAction((id) => `/api/episodes/${String(id)}/search`)
}

/**
 * The acquisition kill switch (FR-A1's brake).
 *
 * Two endpoints behind one boolean, because from the page it is one switch.
 * Resume queues a `compute_wants` server-side, so the jobs view is invalidated
 * as well — otherwise the queue would look unchanged after the one press that
 * definitely changed it.
 */
export function useSetPaused(): UseMutationResult<PauseResult, Error, boolean> {
  const client = useQueryClient()

  return useMutation<PauseResult, Error, boolean>({
    mutationFn: (paused) =>
      apiFetch<PauseResult>(`/api/acquisition/${paused ? 'pause' : 'resume'}`, { method: 'POST' }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: acquisitionStatusQueryKey })
      void client.invalidateQueries({ queryKey: adminSettingsQueryKey })
      void client.invalidateQueries({ queryKey: adminWantsQueryKey })
      void client.invalidateQueries({ queryKey: adminJobsQueryKey })
    },
  })
}
