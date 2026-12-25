/**
 * Fixtures for the admin page (roadmap M14).
 *
 * Shaped exactly like the server's responses — `UserAdminOut`, `InviteOut`,
 * `JobOut`, `RetentionPreviewOut`, `WantOut` and the M14 additions — so a test
 * that passes here is a test against the wire, not against a convenient
 * invention. Ids are spread far apart (users in the single digits, invites in
 * the tens, jobs in the hundreds) so that a `PATCH /api/users/5` in an
 * assertion can only mean one thing.
 */

import type {
  AdminAccount,
  InviteRow,
  JobRow,
  JobsSummary,
  JobTypeInfo,
  OfflineCatalogue,
  QbitStatus,
  RetentionDisk,
  RetentionItem,
  RetentionPreview,
  SettingsPayload,
  SettingsValues,
  WantRow,
} from '@/lib/admin'

/* --- Users and invites ------------------------------------------------ */

/** The viewer: `TEST_ADMIN`'s id, so "(you)" lands on this row. */
export const ADMIN_SELF: AdminAccount = {
  id: 2,
  email: 'admin@example.com',
  role: 'admin',
  timezone: 'Europe/Berlin',
  created_at: '2026-08-01T09:00:00Z',
  is_active: true,
  last_reset_sent_at: null,
}

export const OTHER_USER: AdminAccount = {
  id: 5,
  email: 'leah@example.com',
  role: 'user',
  timezone: 'Europe/Berlin',
  created_at: '2026-08-14T09:00:00Z',
  is_active: true,
  last_reset_sent_at: '2026-09-09T08:00:00Z',
}

export const DISABLED_USER: AdminAccount = {
  id: 6,
  email: 'sam@example.com',
  role: 'user',
  timezone: 'UTC',
  created_at: '2026-08-20T09:00:00Z',
  is_active: false,
  last_reset_sent_at: null,
}

export const ACCOUNTS: AdminAccount[] = [ADMIN_SELF, OTHER_USER, DISABLED_USER]

export const PENDING_INVITE: InviteRow = {
  id: 11,
  email: 'newcomer@example.com',
  created_by: 2,
  created_at: '2026-09-08T10:00:00Z',
  expires_at: '2026-09-15T10:00:00Z',
  used_at: null,
  sent_at: null,
  emailed: false,
  status: 'pending',
}

export const USED_INVITE: InviteRow = {
  id: 12,
  email: 'leah@example.com',
  created_by: 2,
  created_at: '2026-08-14T08:00:00Z',
  expires_at: '2026-08-21T08:00:00Z',
  used_at: '2026-08-14T09:00:00Z',
  sent_at: null,
  emailed: false,
  status: 'used',
}

export const INVITES: InviteRow[] = [PENDING_INVITE, USED_INVITE]

export const CREATED_INVITE_URL = 'https://arc.example.com/invite/tok-abc123'

export const CREATED_INVITE = {
  id: 13,
  email: 'newcomer@example.com',
  expires_at: '2026-09-17T10:00:00Z',
  token: 'tok-abc123',
  url: CREATED_INVITE_URL,
}

/* --- Rules ------------------------------------------------------------ */

/** The seeded first-boot values (`arc/models/settings.py`). */
export const SETTINGS_DEFAULTS: SettingsValues = {
  preferred_groups: [],
  preferred_resolution: '1080p',
  fallback_resolution: '720p',
  look_ahead_n: 1,
  look_ahead_slow: 3,
  slow_swarm_seeders: 20,
  slot_cap_k: 5,
  demand_max_open: 3,
  grace_days_g: 7,
  unwatched_days_d: 21,
  watched_grace_hours: 6,
  min_free_gb: 10,
  sub_lang: 'en',
  audio_lang: 'ja',
  acquisition_paused: false,
  batch_fallback: true,
  batch_prefer_ratio: 3,
  batch_sweep_dry_run: true,
  offline_idle_days: 7,
  trip_max_episodes: 50,
  trip_copy_days: 14,
  trip_pack_min_seeders: 10,
  min_seeders_warn: 3,
}

/** What this server actually holds: three of them moved off the default. */
export const SETTINGS_VALUES: SettingsValues = {
  ...SETTINGS_DEFAULTS,
  preferred_groups: ['SubsPlease', 'Erai-raws'],
  look_ahead_n: 3,
}

export const SETTINGS: SettingsPayload = {
  values: SETTINGS_VALUES,
  defaults: SETTINGS_DEFAULTS,
  overrides: [
    {
      anime_id: 700,
      title: 'Sousou no Frieren',
      preferred_groups: ['Tsundere-Raws'],
      resolution: '2160p',
    },
  ],
}

/* --- Jobs ------------------------------------------------------------- */

export function job(overrides: Partial<JobRow>): JobRow {
  return {
    id: 100,
    type: 'compute_wants',
    payload: {},
    status: 'pending',
    priority: 100,
    attempts: 0,
    max_attempts: 5,
    run_after: '2026-09-10T11:59:00Z',
    locked_by: null,
    locked_at: null,
    last_error: null,
    created_at: '2026-09-10T11:58:00Z',
    started_at: null,
    finished_at: null,
    stop_requested_at: null,
    stop_requested_by: null,
    stop_requested_by_email: null,
    releasable: false,
    release_opens_at: null,
    ...overrides,
  }
}

export const PENDING_JOB = job({ id: 101, type: 'compute_wants', status: 'pending' })

/** Long enough that the table has to truncate it — that is the point of it. */
export const LONG_ERROR =
  'ffmpeg exited with 1: [libx264 @ 0x5586] height not divisible by 2 (1079); ' +
  'conversion failed after 3 frames while burning subtitles from stream 0:2 of the source file'

export const FAILED_JOB = job({
  id: 102,
  type: 'transcode',
  status: 'failed',
  attempts: 3,
  last_error: LONG_ERROR,
  started_at: '2026-09-10T11:40:00Z',
  finished_at: '2026-09-10T11:45:00Z',
})

export const RUNNING_JOB = job({
  id: 103,
  type: 'search_release',
  status: 'running',
  attempts: 1,
  locked_by: 'worker-1',
  started_at: '2026-09-10T11:58:30Z',
})

export const JOBS: JobRow[] = [RUNNING_JOB, FAILED_JOB, PENDING_JOB]

export const JOBS_SUMMARY: JobsSummary = {
  by_status: { pending: 4, running: 1, done: 812, failed: 2, cancelled: 0 },
  by_type_pending: { compute_wants: 1, search_release: 3 },
  worker: { heartbeat_at: '2026-09-10T11:59:50Z', alive: true },
  paused_types: [],
}

/** `DUPLICATE_RUN_WARNING` in `arc/services/jobs/policy.py`: every type's release warning. */
export const DUPLICATE_RUN_WARNING =
  'If the worker is in fact still running it, the job may run twice ' +
  '(its handler is safe to run again).'

/** One job type as `GET /api/jobs/types` answers it; defaults are an interruptible one-off. */
export function jobType(overrides: Partial<JobTypeInfo> & Pick<JobTypeInfo, 'type'>): JobTypeInfo {
  return {
    label: overrides.type,
    group: 'Queue',
    stop: 'interrupt',
    stop_reason: null,
    stop_cleanup: 'Whatever it had not committed is rolled back; Retry runs it again from scratch.',
    pausable: true,
    pause_warning: null,
    pause_refusal: null,
    recurring: null,
    manual_enqueue: false,
    release_warning: DUPLICATE_RUN_WARNING,
    paused: false,
    paused_at: null,
    pending: 0,
    running: 0,
    last_run: null,
    next_run_at: null,
    ...overrides,
  }
}

/** The server's sentences, copied from `arc/services/jobs/policy.py`. */
export const PREPARE_CLEANUP =
  'ffmpeg is killed and the episode is marked failed with “Stopped by an admin” ' +
  '(or stays ready if a valid rendition is already on disk); Retry prepares it again.'
export const SEARCH_REASON =
  'A release search is never interrupted: it adds the torrent to qBittorrent ' +
  'before it records it, so stopping it could leave a download nobody tracks.'
export const NEVER_RELEASE_WARNING =
  'The old run may still complete its step outside Arc; Cancel is the safe choice. ' +
  DUPLICATE_RUN_WARNING
export const WANTS_PAUSE_WARNING =
  'downloads nobody wants any more keep downloading, and nothing new is asked for'
export const NARROWING_REFUSAL =
  'This type cannot be paused: it stops or narrows what qBittorrent fetches ' +
  'or seeds, and holding it back would let Arc keep downloading what nobody wants.'

export const JOB_TYPES: JobTypeInfo[] = [
  jobType({
    type: 'compute_wants',
    label: 'Recompute wants',
    group: 'Acquisition',
    pause_warning: WANTS_PAUSE_WARNING,
    recurring: { priority: 50, schedule: 'every 15 minutes' },
    manual_enqueue: true,
    pending: 1,
    last_run: { status: 'done', finished_at: '2026-09-10T11:45:00Z' },
    next_run_at: '2026-09-10T12:00:00Z',
  }),
  jobType({
    type: 'search_release',
    label: 'Search for a release',
    group: 'Acquisition',
    stop: 'never',
    stop_reason: SEARCH_REASON,
    stop_cleanup: null,
    pause_warning: 'no release is searched for',
    release_warning: NEVER_RELEASE_WARNING,
    pending: 3,
    running: 1,
  }),
  jobType({
    type: 'qbit_cancel',
    label: 'Cancel a download',
    group: 'Acquisition',
    stop: 'never',
    stop_reason:
      'A qBittorrent change is never interrupted: it acts outside Arc and takes seconds.',
    stop_cleanup: null,
    pausable: false,
    pause_refusal: NARROWING_REFUSAL,
    release_warning: NEVER_RELEASE_WARNING,
  }),
  jobType({
    type: 'transcode',
    label: 'Prepare (burn-in encode)',
    group: 'Media',
    stop_cleanup: PREPARE_CLEANUP,
    pause_warning: 'nothing new becomes playable',
  }),
  jobType({
    type: 'retention_sweep',
    label: 'Retention sweep',
    group: 'Retention',
    stop: 'never',
    stop_reason: 'A deletion is never interrupted.',
    stop_cleanup: null,
    pause_warning: 'nothing is deleted',
    release_warning: NEVER_RELEASE_WARNING,
    recurring: { priority: 80, schedule: 'hourly' },
    manual_enqueue: true,
    last_run: { status: 'failed', finished_at: '2026-09-10T11:00:00Z' },
    next_run_at: null,
  }),
]

/* --- Storage ---------------------------------------------------------- */

export const DISK: RetentionDisk = {
  data_dir: { total: 100_000_000_000, used: 62_000_000_000, free: 38_000_000_000 },
  retained: { sources: 40_000_000_000, renditions: 18_000_000_000, total: 58_000_000_000 },
  episodes_retained: 27,
}

export const RETENTION_REASON = 'watched 9 days ago; grace of 7 days ran out 2 days ago'

const RETENTION_ITEM: RetentionItem = {
  episode_id: 9005,
  anime_id: 700,
  anime_title: 'Sousou no Frieren',
  number: 5,
  state: 'ready',
  reason: RETENTION_REASON,
  bytes: 3_200_000_000,
  rendition_dir: '/data/renditions/9005',
  source_dir: '/data/library/frieren',
  torrents: ['abc123'],
  torrent_files: 0,
}

export const RETENTION_PREVIEW: RetentionPreview = {
  dry_run: false,
  bytes: 3_200_000_000,
  episodes: [RETENTION_ITEM],
}

/**
 * The same preview for an episode a season pack is holding (FR-A11): no hash
 * to delete — the pack stays and serves the rest of the show — and one claim
 * given back so it cannot fetch the file again the moment it is unlinked.
 */
export const RETENTION_PREVIEW_BATCH: RetentionPreview = {
  ...RETENTION_PREVIEW,
  episodes: [
    {
      ...RETENTION_ITEM,
      source_dir: null,
      torrents: [],
      torrent_files: 1,
    },
  ],
}

/* --- Offline catalogue (M15.5) ---------------------------------------- */

/**
 * Relative to *now*, because the tab reports an age: a fixed timestamp would
 * read "2 years ago" the year after it was written. The extra hour keeps the
 * rounding off the boundary, so "3 days ago" cannot flip to "4 days ago"
 * between the fixture being read and the assertion running.
 */
function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000 - 3_600_000).toISOString()
}

/** A healthy import: both sources, three days old, nothing to act on. */
export const OFFLINE_CATALOGUE: OfflineCatalogue = {
  sources: [
    {
      source: 'manami',
      version: '2026-09-07',
      imported_at: daysAgo(3),
      rows: 41_537,
      checksum: 'a'.repeat(64),
    },
    {
      // Fribb ships an ETag, not a tag — the tab shows the first 12 of it.
      source: 'fribb',
      version: 'b3c1d9f4a77e2c05e9b1d3f6a8c0e2b4d6f8a0c2',
      imported_at: daysAgo(3),
      rows: 32_281,
      checksum: 'b'.repeat(64),
    },
  ],
  stale: false,
  anime_rows: 41_537,
  id_rows: 32_281,
}

/** The same import, two missed Mondays later. */
export const OFFLINE_STALE: OfflineCatalogue = { ...OFFLINE_CATALOGUE, stale: true }

/** A deployment where the job has not run yet. */
export const OFFLINE_NEVER: OfflineCatalogue = {
  sources: [],
  stale: true,
  anime_rows: 0,
  id_rows: 0,
}

/* --- Acquisition ------------------------------------------------------ */

export const WANTS: WantRow[] = [
  {
    user_id: 5,
    user_email: 'leah@example.com',
    episode_id: 9006,
    episode_number: 6,
    anime_id: 700,
    anime_title: 'Sousou no Frieren',
    state: 'downloading',
    unavailable_reason: null,
  },
  {
    user_id: 2,
    user_email: 'admin@example.com',
    episode_id: 9101,
    episode_number: 1,
    anime_id: 701,
    anime_title: 'Dungeon Meshi',
    state: 'unavailable',
    unavailable_reason: 'no release matched the rules after 6 attempts',
  },
]

export const QBIT: QbitStatus = {
  reachable: true,
  version: 'v4.6.5',
  error: null,
  torrents: [
    {
      hash: 'abc123',
      name: '[SubsPlease] Sousou no Frieren - 06 (1080p).mkv',
      state: 'downloading',
      progress: 0.42,
      size: 1_400_000_000,
      dlspeed: 5_200_000,
      upspeed: 0,
      episode_id: 9006,
      kind: 'single',
      wanted_bytes: null,
    },
    {
      // A pack: Arc's own row says so, it belongs to no single episode, and
      // the size it reports is the one file it was taken for — 2.5 GB, never
      // the payload it is sitting inside (FR-A11).
      hash: 'def456',
      name: '[Judas] Kimetsu no Yaiba [BD 1080p]',
      state: 'downloading',
      progress: 0.08,
      size: 2_684_354_560,
      dlspeed: 3_100_000,
      upspeed: 0,
      episode_id: null,
      kind: 'batch',
      wanted_bytes: 2_684_354_560,
    },
  ],
}

export const QBIT_DOWN: QbitStatus = {
  reachable: false,
  version: null,
  error: 'connection refused: qbittorrent:8080',
  torrents: [],
}
