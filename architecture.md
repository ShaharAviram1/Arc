# Arc — Architecture

> Living document. Update whenever the stack, a component boundary, or an
> integration changes. Last updated: 2026-12-25.
> Companions: [spec.md](spec.md), [roadmap.md](roadmap.md), [CLAUDE.md](CLAUDE.md).

## 1. Stack at a glance

| Layer | Choice | Why |
|---|---|---|
| Server language | Python 3.14 (latest; `uv`-managed) | Best ecosystem for the hard parts: anime filename parsing (`anitopy`), ffmpeg orchestration, qBittorrent client libs, Anthropic SDK. |
| Web framework | FastAPI + Uvicorn | Async, typed, auto-docs; easy streaming/range responses. |
| ORM / migrations | SQLAlchemy 2.x (async) + Alembic | Standard, typed models, migration history. |
| Database | PostgreSQL 18 | Multi-user, concurrent API + worker processes, JSONB for parse results and rec runs. |
| Background jobs | Postgres-backed job table + dedicated worker process (same codebase) | No Redis to run. Jobs are rows claimed with `SELECT … FOR UPDATE SKIP LOCKED`. Scheduler runs inside the worker (APScheduler). |
| Media prep | ffmpeg / ffprobe (subprocess) | Remux to fMP4 HLS (video copied, AAC audio, WebVTT subtitles) by default; transcode to H.264/AAC with burned-in subtitles as the fallback (M20). |
| Torrent client | qBittorrent (sidecar container) via Web API | Battle-tested, own debug UI, category/save-path control. |
| Catalogue | AniList GraphQL API (no auth) | Titles, relations, airing schedule, cover art. |
| List sync | MyAnimeList API v2 (OAuth 2.0 PKCE) | Where users' lists live. |
| Releases | Nyaa RSS search feed | Public, no account. |
| LLM | A provider chain (§5.6, FR-R7): Gemini's free AI Studio tier by default over its OpenAI-compatible endpoint, a paid OpenRouter fallback, Anthropic (`claude-opus-5`, adaptive thinking, structured outputs) selectable at either end | Recommendations with argued cases; match suggestions for unsure files. |
| Client | React 19 + TypeScript 6 + Vite | SPA; rich player ecosystem. |
| Client data | TanStack Query + fetch | Cache/invalidation for API data. |
| Live updates | Postgres `LISTEN`/`NOTIFY` → server-sent events (`GET /api/events`) → `EventSource` | The write is in the worker and the tab is on the api, so the event has to cross a process boundary; the database is the one thing both already hold a connection to. No broker, no dependency. Polling stays as the fallback (§5.9). |
| Player | hls.js (native HLS on Safari) | HLS playback in browser. |
| Installable app | `vite-plugin-pwa` (Workbox `generateSW`) + a web app manifest (M18, owner 2026-10-04) | Add to Home Screen on an iPad or iPhone opens Arc full screen. The service worker holds the app shell only; it never touches `/api` or `/media` (§3, "Installable web app"). |
| Styling | Tailwind CSS (v4); since M22 the redesign's tokens, self-hosted Inter and Sora (`@fontsource-variable` packages) served same-origin, and a motion layer built with the Motion library (`motion`, owner 2026-12-25) over CSS tokens (§3 "Client shell and design tokens (M22)") | Fast, consistent, dark-first UI. Motion required (owner 2026-12-25); the Motion library replaced the first CSS-only call on the owner's later word the same day. |
| Auth | Session cookies (HTTP-only, Secure, SameSite=Lax), Argon2 password hashes; since M22 password reset and change (§7) | Simple, robust for a small user base. Token (bearer) sign-in for the native app is deferred to M23 (owner 2026-12-25); the M22 reset and change code ends sessions by `user_id` and reads the cookie only through `resolve_session`, so it applies to any later session kind. |
| Email (M22) | Python's own `smtplib` (`SMTP` / `SMTP_SSL`) called through `asyncio.to_thread`, from background jobs; SMTP configured only in env (§9) | Account email only (spec FR-E1): a handful of messages a month needs no async mail library and no new dependency. Relay or own server is open (spec §9) and invisible to the code. |
| Deploy | Docker Compose: `api`, `worker`, `db`, `qbittorrent`, `caddy` | One-box deploy on any VPS that permits torrent traffic. Caddy terminates TLS and serves the built client. |
| Tests | pytest + pytest-asyncio, httpx test client, Vitest for client | ffmpeg and qBittorrent mocked in CI. |
| Lint/format | ruff, mypy (strict on core packages), typescript-eslint (type-checked rules) + prettier | TypeScript stays on 6.x until typescript-eslint supports 7. M16 looked and dropped it (owner, 2026-09-18: TS 7 is not ready); revisit when typescript-eslint does. |

## 2. System diagram

```
                     ┌──────────────┐
   browser ───HTTPS──▶    caddy     ├── static client (built React)
                     └──────┬───────┘
                            │ /api, /media
                     ┌──────▼───────┐        ┌──────────────┐
                     │   api        │◀──────▶│   postgres   │
                     │  (FastAPI)   │        └──────▲───────┘
                     └──────┬───────┘               │ jobs, state
                            │ shared volume         │
                     ┌──────▼───────┐        ┌──────┴───────┐
                     │ media volume │◀──────▶│   worker     │──▶ ffmpeg
                     │ /data/…      │        │ (scheduler + │──▶ AniList
                     └──────▲───────┘        │  job runner) │──▶ MAL
                            │                └──────┬───────┘──▶ Nyaa RSS
                     ┌──────┴───────┐               │ Web API   ──▶ Anthropic
                     │ qbittorrent  │◀──────────────┘
                     └──────────────┘
```

Two Python processes share one codebase and one database:

- **api** — HTTP only. Auth, CRUD, progress reporting, media serving. Never
  runs ffmpeg or talks to Nyaa directly; it enqueues jobs.
- **worker** — claims jobs from the `jobs` table and runs the scheduler
  (periodic AniList refresh, Nyaa polling, MAL re-import, retention sweep,
  qBittorrent polling). Can be scaled to more than one instance safely
  because of `SKIP LOCKED`. A group of job types with a *process* cap below
  `WORKER_CONCURRENCY` — `transcode` and `offline_encode` together, capped by
  `MAX_TRANSCODES` (M19) — is not claimed at all while this process is already
  running its cap's worth, so an encode waiting for an ffmpeg slot never holds
  a concurrency slot the short jobs need. `remux` (M20) is a group of its own,
  capped by `MAX_REMUXES` (default 2), so a full encode group does not by
  itself hold back a remux — but every claim still needs one of the
  `WORKER_CONCURRENCY` slots, so a remux runs beside a full encode group only
  when `WORKER_CONCURRENCY` > `MAX_TRANSCODES` (both default 2; production
  runs `WORKER_CONCURRENCY=3`, owner 2026-10-13). `remux_live` (M20 T6, the
  progressive remux of §5.3d) is a third group, capped by `MAX_LIVE_REMUXES`
  (default 1): it runs as long as its download, and **production must set
  `WORKER_CONCURRENCY=3`** (approved, owner Q13 2026-10-13; the code default
  stays 2) so one live remux never halves the queue.

One arrow the diagram does not draw: the worker's writes **announce
themselves** over Postgres `LISTEN`/`NOTIFY` on the `arc_events` channel, and
the api fans them out to open browsers as server-sent events
(`GET /api/events`, §5.9). It is the only path from worker to browser, and
nothing depends on it — every page that reacts to an event also polls.

### Job queue mechanics (M1)
- Claim: one statement, `SELECT … WHERE status='pending' AND run_after <= now()
  ORDER BY priority, run_after, id LIMIT 1 FOR UPDATE SKIP LOCKED`; the same
  transaction sets `running`, `locked_by`, `locked_at`, `started_at`, and
  increments `attempts` (so a crash still burns an attempt).
- Handler runs in its own session; on success the runner commits handler work
  then marks `done`; on exception it rolls back handler work, stores the error
  (truncated, with traceback tail) and either reschedules with backoff
  (10 s, 60 s, 300 s, then ×5, capped at 1 h) or marks `failed` once
  `attempts >= max_attempts`. Unknown job type → `failed` immediately.
- Dedupe: optional `dedupe_key` stored in `payload`; an enqueue with a key
  that matches a `pending`/`running` job of the same type returns that job.
- Crash recovery, two rules with different questions (`jobs/runner.py`):
  - **By identity, at start-up.** `requeue_orphans(session, identity)` runs
    once, before the first claim, and returns every `running` job whose
    `locked_by` is not this process's identity (or is null) to `pending`
    (`run_after` = now, `last_error` "worker restarted while the job was
    running"), or to `failed` if attempts are exhausted. It ignores
    `locked_at` entirely: Arc runs **one worker per deployment** (§8), so a
    lock held by another identity is held by a process that is gone, whether
    it was taken two hours or two seconds ago. This is the one part of the
    queue that is not safe with two live workers — a second worker's
    in-flight rows would be requeued underneath it.
  - **By age, periodically.** `requeue_stale` (every 5 min, and once at
    start-up after the reclaim) returns `running` jobs whose lock is older
    than `WORKER_STALE_AFTER` (2 h). It is the backstop for the case identity
    cannot see: *this* worker's own in-process task dying without the loop
    noticing. Transcodes push `locked_at` forward while they work, so it
    bounds silence rather than work.
- Shutdown: on SIGTERM/SIGINT the loop stops claiming (rechecked after the
  concurrency slot is taken, so no job is started after the signal), in-flight
  jobs get `WORKER_DRAIN_TIMEOUT` (10 s) to finish, and anything still running
  is cancelled and reset to `pending`, due at once. That budget has to fit
  inside the worker container's `stop_grace_period` (15 s, §8): Docker's
  SIGKILL lands at the end of the grace whatever the drain is doing.
- Priorities (lower first): `mal_push` 10, `transcode` 0–500 by user
  distance, `offline_encode` 520 for a copy asked for from a ready episode and
  600 + 10 × position for a trip's (M19 — always behind every transcode, so a
  pending transcode is always claimed first), `poll_qbit` 50, `match_file` and the catalogue sweep
  schedulers 100, `compute_wants` 120, `search_release` 150, imports,
  catalogue refreshes and library scans 200 — so a write a person is
  waiting for never queues behind bulk work. Bulk jobs hold a slot for
  about two minutes at most (import chunks of 50 spaced 2 s).
- Per-process caps (`jobs/loop.py`, `process_caps`): the loop counts what it
  is running by type, adds the counts up per capped **group**
  (`full_types`), and passes every type of a group at its cap to the claim as
  `exclude_types`, one `Job.type NOT IN (…)` clause. Two entries:
  `{transcode, offline_encode}` → `MAX_TRANSCODES` (a group since M19,
  2026-10-05: both run a whole-episode ffmpeg, and both take the one
  `transcode_semaphore`), and since M20 `{remux}` → `MAX_REMUXES` (a remux
  copies the video and takes no semaphore; its own group so it does not count
  against the encoders), and since M20 T6 `{remux_live}` → `MAX_LIVE_REMUXES`
  (1; a live remux holds its claim for as long as the download runs). The
  groups do not add slots: with the encode group
  full, a remux is claimed only if `WORKER_CONCURRENCY` leaves one free, i.e.
  `WORKER_CONCURRENCY` > `MAX_TRANSCODES`. Nothing is reprioritised — an excluded
  type keeps its place and is claimed in the usual order the moment a slot
  frees — and the media semaphore stays the safety net for what the loop
  cannot see (a second worker process, or `MAX_TRANSCODES` lowered under a
  claim already made). One INFO line when the gate closes and one when it
  opens, not one per poll.
- API: `POST /api/jobs`, `GET /api/jobs/{id}`, `GET /api/jobs` (admin-only
  from M2). Success status is `done`. M14 adds the admin queue view's controls:
  `GET /api/jobs/summary` (depths per status, pending work per type, and the
  worker's liveness), `POST /api/jobs/{id}/retry` (`failed`/`cancelled` →
  `pending`, attempts reset, `last_error` kept) and `POST /api/jobs/{id}/cancel`
  (`pending` → `cancelled`; a `running` job cannot be stopped safely from
  another process, so that is a 409 — until M22, which adds Stop, Release,
  Run now and pauses per type, below). Both are status-guarded UPDATEs in
  `arc/services/jobs/queue.py` (`WHERE id = … AND status IN (…)`, 409 when no row
  matches), so a worker claiming the row between the read and the write cannot
  end up with executing work marked cancelled; the worker's next poll acts on
  whatever the table then says.
- The worker's liveness file (`$DATA_DIR/worker.heartbeat`, rewritten every
  30 s, stale after 90 s) lives in `arc/services/jobs/heartbeat.py` so that the
  API can `stat` it without importing the worker; `arc.worker` re-exports the
  names the container healthcheck (`python -m arc.worker --check`) uses.
- **Job control (M22, spec FR-D6).** Everything below is admin-only and
  goes through status-guarded UPDATEs like retry and cancel.
  - **Policy.** `arc/services/jobs/policy.py` holds one
    `JobPolicy(type, label, group, stop: 'interrupt'|'never', pausable,
    pause_warning, recurring, manual_enqueue)` per job type. It imports only
    the `names` modules, so the api (which cannot import the handler
    registry — handlers register in the worker only) and the worker read the
    same table; a test imports `arc.worker` and asserts every registered type
    has a policy and no policy names an unknown type. `stop: never` covers
    `mal_push` and `mal_push_all` (an interrupt between the MAL write and its
    log row would break the MAL non-negotiable), `mal_import` (T4 finding: a
    token refresh it makes is committed only with the handler, and MAL
    rotates the refresh token, so an interrupt after a refresh would force a
    re-link), `search_release` (adds a
    torrent before it commits and holds the pack lock), the six `qbit_*`
    changes (outside Arc, seconds long), `poll_qbit` (fix round 1: it
    deletes, rechecks, stops and starts torrents before it commits; still
    pausable, with an honest warning), and `delete_episode_files`,
    `retention_sweep`, `trip_release` and `offline_settle` (they delete files
    before writing rows). Interrupt with cleanup: `transcode` and `remux`
    (episode `preparing` → `failed` "Stopped by an admin", or `ready` when a
    valid rendition is already on disk; the staging directory is cleared by
    `discard_stale_staging` on the next run), `offline_encode` (copy →
    `failed` through `publish_copy`), `remux_live` (payload stage `refused`,
    the live directory removed, the episode left downloading). Every other
    type is interrupt with rollback only (each Writer checks its handler for
    chunked commits; partial progress must be idempotent).
  - **Stop.** `POST /api/jobs/{id}/stop`: a pending job is cancelled (the
    existing path); a running `interrupt` job gets `stop_requested_at` and
    `stop_requested_by` in a guarded UPDATE (202); a running `never` job gets
    the same UPDATE but is never interrupted — 409 with the reason and "You
    may release it if it has not finished in 60 s." (the kept request is what
    opens Release). In the worker, `loop.py::_watch_stops` runs every 2 s
    (`deliver_stops`: `SELECT id, started_at FROM jobs WHERE id = ANY(:handling)
    AND status = 'running' AND stop_requested_at IS NOT NULL`) and cancels a
    handler only when the row's `started_at` is that run's own. Everything
    kept per run — `runner.StopRegistry`'s `handling` and `stopping`, and the
    log tail — is keyed by the **run key** `(job id, started_at)`, so a row
    released and claimed again (a second run of the same id, possibly in the
    same worker) is never cancelled, cleaned up after or forgotten by the
    first run; `leave` removes only its own key. The stop calls
    `task.cancel("stopped by an admin")`. `runner.run_job` gains
    `except asyncio.CancelledError`: for an id in `stopping` it calls
    `current_task().uncancel()` exactly once, runs the type's cleanup in a
    fresh session (registered beside the handler as `register(type,
    on_stop=…)`, a worker-only hook) and finishes the row `cancelled` with
    `last_error` "Stopped by an admin (<email>) at …"; any other cancel is
    re-raised, so the shutdown drain (which requeues) is unchanged and the
    two sets never mix. The cleanup session first locks the row (`SELECT …
    FOR UPDATE`) and runs the hook only while it is still `running` with this
    run's `started_at`; a hook writes the payload only through
    `registry.merge_payload` (`payload || …` in SQL, guarded on the same
    status and `started_at`), never from the claim-time copy. A handler that
    swallows the stop and returns is logged and `uncancel()`-ed, and its work
    stands (`done`); `media.jobs._stop` waits for the warm task with
    `asyncio.wait` and re-raises the caller's own cancellation rather than
    swallowing it. A row an admin asked to stop is never silently undone:
    `_reclaim` (start-up orphans, the stale sweep) and the drain's
    `_requeue_cancelled` end it `cancelled` and mark it for cleanup. `_finish`'s WHERE keeps `status = 'running'`, so a
    stop that lands after the handler committed leaves the job `done`.
    ffmpeg dies with its process group (`run_ffmpeg`'s `_kill_group`;
    `live.py` and `probe.py` kill theirs; `remux._run` is checked and gains
    the kill if it lacks it). On any exit but success — a stop, a drain, a
    timeout, a progress write that failed — `run_ffmpeg` kills the group
    and then cancels **and waits for** its two reader tasks
    (`_cancel_and_wait`) before the cancellation or error goes on up: the
    progress reader commits through the handler's session, and one left
    mid-`commit()` made the runner's rollback and the session's close raise
    `IllegalStateChangeError`, which turned a drain into a retry (CI run
    51744539192). Retry is the existing `retry_job`.
  - **Release.** `POST /api/jobs/{id}/release {then: requeue|cancel}`:
    allowed only for a running job whose worker heartbeat is stale or whose
    `stop_requested_at` is more than 60 s old, else 409; `runner._reclaim`-
    style guarded updates. The only way out for a stuck `never` job. Every
    type's policy has a `release_warning` (T12b), in `GET /api/jobs/types` for
    the dialog: `DUPLICATE_RUN_WARNING` ("If the worker is in fact still
    running it, the job may run twice (its handler is safe to run again).")
    for an interruptible type, and for a `never` type "The old run may still
    complete its step outside Arc; Cancel is the safe choice." followed by
    the same sentence. Every job row (`JobOut`, and so the list, the detail
    and every action's answer) carries `releasable` — `queue.releasable`
    itself, the function the route refuses with, against the heartbeat as
    that request sees it — `release_opens_at` (`queue.release_opens_at`: the
    stop plus 60 s for a running job with a stop pending, else null; the
    rule's one copy uses it) and `stop_requested_by_email` (one `users`
    lookup per response; null when nobody asked or the account is gone). Release with `cancel` sets `payload.stop_cleanup_pending`;
    the worker's stop watcher runs `runner.clean_up_released` at start-up and
    every `RELEASED_CLEANUP_SECONDS` (30 s): each flagged `cancelled` row is
    locked (`SKIP LOCKED`), the type's `on_stop` hook runs with
    `ctx.job.status = cancelled` (so a released prepare job's episode becomes
    `failed`, retryable, without a restart), and the flag is cleared in the
    same transaction — idempotent, and a failing hook is logged and not
    retried. With the worker dead, nothing runs the pass until it starts, and
    the start-up sweeps (`sweep_transcodes` requeues an episode left
    `preparing`) repair the rest.
  - **Run now.** `POST /api/jobs/{id}/run-now` on a pending job sets
    `run_after = now` and `priority = min(priority, 1)`; 409 when it is not
    pending (checked first, so a running job of a paused type says "only a
    pending one can") or its type is paused. It changes when a row runs, never what it does: `search_release`
    still re-checks `SEARCHABLE` and the pause and storage hold under its
    lock.
  - **Pause per type.** `job_type_pauses` (§4); `PUT`/`DELETE
    /api/jobs/types/{type}/pause`. `runner.claim_statement` adds
    `NOT EXISTS (SELECT … FROM job_type_pauses WHERE type = jobs.type)`
    inside its one statement (`NOT EXISTS` rather than `NOT IN`, so the
    statement's `NOT IN` keeps meaning only the per-process cap), so a pause
    is always fresh and costs no round trip; a running job keeps running.
    Not pausable: `qbit_cancel`, `qbit_reselect`, `qbit_forget_pack` and
    `qbit_apply_policy` (holding them back would keep fetching or seeding
    what nobody wants). The stop is only deliverable while the handler itself
    is awaited (`runner.StopRegistry` brackets it), never during the
    handler's commit or `_finish`; `_finish` writes only while the row is
    still `running` with this run's `started_at`, so a released row is never
    overwritten by the run it was taken from; a claim clears any earlier
    stop request.
  - **Recurring tasks.** `GET /api/jobs/types` answers, per type, the
    policy, `paused`, pending and running counts, the last run (status and
    finish of the newest done or failed row) and `next_run_at`. The
    APScheduler schedule lives only in the worker's memory, so the worker
    writes `DATA_DIR/worker.schedule.json` (each scheduler job's
    `next_run_time`) on every heartbeat, next to the heartbeat file and read
    by the api the same way (`heartbeat.py`); missing means null. `POST
    /api/jobs/recurring/{type}/run` enqueues with the scheduler's priority and
    `dedupe_key = type`, then runs the row now: **202** when it queued a new
    row, **200** with `already_queued` (an existing pending row, made due now)
    or `already_running` (left alone) otherwise; 409 when the type is not
    recurring or is paused. `POST /api/jobs` of a recurring type dedupes on
    the type the same way. The last run per type is a `LATERAL … LIMIT 1`
    over the known types, served by `ix_jobs_type_last_run`. `compute_wants`
    run by hand computes exactly the scheduled rule.
  - **The Admin page and Users tab as built (M22 T12b).** `pages/Admin.tsx`:
    a Sora title, the explanation, the review-queue line, then — on every
    tab — the paused-types chip (`useJobsSummary(HEADER_REFETCH_MS)`, a 60 s
    poll sharing the summary's cache entry with the Jobs tab's 15 s one; the
    types' labels through `useJobTypeLabels`, enabled only while something is
    paused and not polled), and the five sections as a `Segmented` named
    "Admin sections" (the same buttons, `aria-pressed`, `?tab=` as before;
    it scrolls sideways inside itself at 390 px). Every tab but Jobs is on
    the M22 tokens; the shared pieces in `components/admin/ui.tsx` and
    `styles.ts` carry the look: `panelClass` is `CARD_CLASS` with padding,
    `TableScroll` a card that scrolls sideways, `SectionHeading` Sora, `Pill`
    a state chip (`chipToneClass`: ok → ready, warn → airing, bad → failed,
    busy → on-device, muted → soon; words always), the primary a teal pill;
    the disk bar draws with `scaleX`. Users tab (FR-E3): a **Last reset
    email** column (`last_reset_sent_at`, "never"); **Reset password** on
    every active account (none on a deactivated one) opens
    `PasswordResetDialog` (the jobs `Dialog`): **Copy a link** or, only while
    `GET /api/admin/email` says `configured`, **Email it to <address>**
    (otherwise one sentence says the link can only be copied), and **Valid
    for (hours)** 1..72, default 24, checked client-side (a whole number in
    range, else the field says so and submit is off). The request's answer
    lives only in the dialog body's own mutation (`useCreatePasswordReset`,
    `gcTime: 0`, reset on unmount): the URL is shown once with Copy and the
    shown-once note, never written to the query cache or logged, and gone
    when the dialog closes; reopening is a fresh form. A 202 says the link
    is being emailed and that the send is in Jobs; every 4xx (409
    deactivated, 409 email not configured) is shown inline in the dialog.
    Invites: **Send by email** (a checkbox) appears only when an address is
    typed and email is configured, and adds `send_email: true` (the body is
    otherwise exactly as before); an emailed answer shows a note instead of a
    link. A **Delivery** column reads "link", "emailed" with "sent <date>",
    or "not sent" with the hint to look in Jobs or revoke and re-issue. The
    **Account email** panel (`EmailPanel`) shows configured or not, host,
    port, TLS and from (never a password), and **Send a test email** (only
    while configured): 202 → "queued as job #N … look at that job in Jobs";
    a 409 is shown. Renamed labels: none.
  - **Log tail.** `run_job` sets a `contextvars` run key; a logging handler
    (`arc/services/jobs/logtail.py`, on the root logger) keeps a 50-line
    deque and the highest level logged per run, and `_finish` writes it to
    `jobs.log_tail` (≤ 4 KB, newest lines kept) only for a run that did not
    end `done` or that logged a warning or worse. It is in `GET
    /api/jobs/{id}` (`JobDetailOut`) only, never in the list (deferred
    there). Each line is redacted on the way in: extras named like a
    credential, walked recursively through dicts and lists; query parameters
    whose name contains key, token, secret, password, code, state, signature
    or credential; JSON- or repr-shaped `"…token…": "…"` pairs; bearer
    tokens; invite, MAL-callback and `/reset-password/` URLs.
  - **Enqueue allow-list.** `POST /api/jobs` accepts only types whose policy
    says `manual_enqueue` (the recurring sweeps plus `noop` and `fail_once`);
    anything else is 422 "not a job that can be queued by hand".
  - **Stuck filter.** `GET /api/jobs?stuck=1`: running with
    `stop_requested_at` set, or `locked_at` older than 30 min with a stale
    heartbeat.
  - **The Admin Jobs tab as built (M22 T12a).** `components/admin/JobsTab.tsx`
    plus `components/admin/jobs/` (`JobActions`, `JobDrawer`,
    `RecurringPanel`, `TypesPanel` with `PausedTypesChip`, `Dialog`,
    `tones.ts`); the wire is `lib/admin.ts` (`useJobTypes`, `useJobDetail`,
    `useStopJob`, `useReleaseJob`, `useRunJobNow`, `useRunRecurring`,
    `useSetTypePaused`). The list, summary, types and an open detail poll
    every 15 s and all sit under `adminJobsQueryKey`, so every control
    invalidates them together when its request settles; nothing is
    optimistic. Filters: status, type (fed by `GET /api/jobs/types`,
    "Label (type)"), and a "Stuck only" filter chip (`stuck=1`). Row
    controls per status: pending → Run now (disabled with the server's
    paused sentence while its type is paused) and Cancel; running → Stop and,
    when releasable, Release; failed/cancelled → Retry; every row → Details.
    Stop opens a confirmation: an `interrupt` type names its `stop_cleanup`;
    a `never` type shows its `stop_reason` and "Stop records the request
    without interrupting it." plus the server's `RELEASE_LATER` sentence, and
    the expected 409 is shown under the row. Release is shown enabled when
    the row says `releasable`, or once the server's `release_opens_at` has
    passed (a timer re-renders the row then, so it opens without waiting for
    the poll; since T12b the client has no copy of the rule, no 60 s constant
    and no worker-alive input), disabled while the type's policy has not
    loaded, and shown disabled with "Release opens at <time>" while a stop
    is younger; the server re-checks and its 409 is shown. The Release
    dialog shows the type's `release_warning` (the server's, for every type), offers requeue or cancel (cancel
    preselected for a `never` type, requeue otherwise), and needs the job's
    number typed. The Recurring panel lists each recurring type with its
    schedule, last run, next run (or "unknown"/"paused") and Run now, with a
    distinct message for 202, `already_queued` and `already_running`. The
    Job types panel groups types by the server's group with counts and a
    Pause toggle (a confirmation quoting `pause_warning`; Resume is direct),
    or the `pause_refusal` for a type that may not be paused. The chip
    "Paused: <labels>" (`PausedTypesChip`, from the summary's
    `paused_types`) is in the Admin header since T12b, not on the tab. The detail drawer shows the status, attempts, priority, worker,
    every timestamp, the stop (when, and by whom from the row's
    `stop_requested_by_email`, else "user #<id>"), the payload pretty-printed, the full last error and the
    `log_tail` (monospace, scrollable, Copy). Dialogs are portalled,
    `role="dialog"` `aria-modal`, focus moves in and is trapped, Escape and a
    backdrop click close, focus returns to the opener; they enter and leave
    through Motion (`fade`, `rise`, a 32 px slide for the drawer), none under
    reduced motion. Every 404/409/422 from these routes is shown inline with
    its `detail` (`adminErrorMessage`).

## 3. Repository layout

```
arc/
  server/
    pyproject.toml
    alembic/                     migrations
    arc/
      main.py                    FastAPI app factory
      worker.py                  job loop + scheduler entrypoint
      config.py                  pydantic-settings (env)
      db/                        engine, session, base models
      models/                    SQLAlchemy models (one file per aggregate)
      api/                       routers: health, events, auth, invites, users,
                                 jobs, settings, anime, catalog, catalogue,
                                 list, schedule, home, review, acquisition,
                                 retention, media, media_stream, playback,
                                 offline_copies, pins, sync, mal, recs (+ csrf, deps
                                 and the schema and
                                 `episode_extras` helpers they share; there is
                                 no `admin` router — the admin panel is the
                                 admin-gated half of these)
      services/
        anilist/                 GraphQL client + cache refresh
        mal/                     OAuth, import, write log, sync rules
        nyaa/                    RSS query builder, candidate parsing, ranking
        qbit/                    qBittorrent Web API client
        library/                 file watcher, parser (anitopy), matcher, scoring
        media/                   ffprobe, transcode plan, HLS packaging, the
                                 small offline copy (copies.py rules,
                                 offline.py job — M19)
        acquisition/             want computation, window logic, samples (FR-A8),
                                 demands (M21), keeps (keep.py, M22)
        catalog/                 source protocol, AniList+MAL service, breaker,
                                 cache, seasons, list states, local search
          offline/               M15.5: the weekly manami + Fribb import
        tmdb/                    M15.5: key art, episode stills and credits
                                 for what AniList has not filled
                                 (download, parse, importer, job)
        playback/                resume, completion, what watching costs a list
                                 entry; `watched.py` is the leaf holding
                                 FR-W5's "what counts as watched", which the
                                 API and the wants reconciler both read
        retention/               cleanup rules, holds, floor eviction
        pins.py                  per-user show pins, "Keep files" (FR-T8, M20)
        devices/                 what devices send about themselves: the
                                 event-log reports (reports.py, 2026-10-30)
        storage.py               free space on the data volume (FR-T4, FR-T6);
                                 a leaf read by both retention's disk page and
                                 acquisition's storage guard
        recs/                    candidate pool, continuations, model prompt,
                                 schema, provider chain
        jobs/                    job table, claim/run/retry, handlers registry,
                                 worker heartbeat (read by the API's summary);
                                 M22: policy.py (stop/pause/recurring/manual
                                 rules both processes read), the schedule file
        email/                   M22: SMTP config, sender (smtplib in a
                                 thread), plain-text templates, email jobs
        settings.py              validation + reads/writes of the rules table
      core/                      security, sessions, errors, logging
    tests/
      fixtures/release_names.txt corpus of real filenames + expected parse
  client/
    package.json, vite.config.ts   (Tailwind v4: theme lives in src/index.css, no tailwind.config)
    src/
      app/                       the route table (router.tsx)
      pages/                     Home, Schedule, Search, List, Show, Player,
                                 Mal, Recs, Review, Admin, HowArcWorks,
                                 Downloads (FR-S9), Login, Invite, NotFound,
                                 ForgotPassword, ResetPassword, Account (M22)
      components/                Layout (the app shell), route guards, shared
                                 pieces (CoverThumb, ListStatusControl,
                                 OfflineButton — the Keep offline icon button
                                 of the show rows and the player, §5.4d, …)
        admin/                   the five admin tabs (Users, Rules, Jobs,
                                 Storage, Acquisition)
        ui/                      design primitives (M15): Artwork, Button,
                                 Chip, Row, Shelf, Segmented, Eyebrow,
                                 HeroFrame, PosterWash, AspectProbe, Skeleton,
                                 EmptyState + styles.ts, aspect.ts (the
                                 remembered shape of every picture measured)
      player/                    hls.js wrapper (also plays a device file),
                                 progress reporter, source.ts (file vs
                                 stream, FR-S9)
      offline/                   M18: store.ts (IndexedDB key/value, DB `arc`,
                                 memory fallback), network.ts (observed
                                 online/offline), outbox.ts (FR-S8 progress
                                 queue + flush triggers), useOutbox.ts,
                                 OutboxProblems.tsx (§5.4c); FR-S9 (§5.4d):
                                 opfs.ts (episode files), download.ts (the
                                 pure chunk downloader), downloadWorker.ts,
                                 downloads.ts (DownloadManager),
                                 useDownloads.ts, cache.ts (remembered user,
                                 pages, positions, posters)
      lib/                       the typed API layer (hand-written fetch +
                                 TanStack Query hooks, one module per area),
                                 auth context, the event stream, media queries,
                                 pwa.ts (service-worker + manifest options, M18)
                                 and install.ts (Home Screen detection)
  deploy/
    docker-compose.yml         production stack
    docker-compose.dev.yml     override: db + qbittorrent on localhost for local dev
    docker-compose.host.yml    override: binds arc_data to ARC_DATA_DIR (added by make)
    Caddyfile
    backup.sh / restore.sh     the backup sidecar's loop and the restore path
  scripts/
    dev.sh                     make dev: compose db+qbit, then api + worker + vite
    capture_*.py               fixture recorders (AniList, MAL, TMDB, offline, matching)
    make-pwa-icons.sh          opaque Home Screen icons from icon-512.png (ffmpeg, M18)
  .github/workflows/ci.yml     server / client / lint, on push and PR (§10)
  Makefile                     dev / dev-db / test / lint / fmt / migrate / revision /
                               up / down / logs / ps / backup / backups / restore / clean
  .env.example                 at repo root (compose is invoked with --env-file .env)
  spec.md
  architecture.md
  README.md
```

### Client shell and design tokens (M15)

*M22 replaces the shell, the navigation and the tokens described in this
section (next section); what follows is M15's design, kept as the record and
still true of everything M22 does not name — the artwork rules, the shelf's
drag and arrows, the Schedule window.*

The chrome is a **68px top toolbar**, not the 240px left sidebar it replaces:
the logo, `Watch Now` (`/`), `Browse` (`/search`) and `Schedule`
(`/schedule`) in the centre, then the search field and a 36px avatar.
Everything that is a destination but not a daily one — My List (`/list`),
MyAnimeList, Review (with its pending count), Admin for admins, the account
email, "Acquisition paused" for an admin, and Log out — lives behind the
avatar, as a disclosure rather than an ARIA menu so its links keep the link
role. `/recs` keeps working and is reached from Browse and from Home's
"Picked for you" shelf.

M16's fourth toolbar entry for the demo account, **How Arc works**
(`/how-arc-works`, `pages/HowArcWorks.tsx`, with its Watch Now strip and the
`mainNav(isDemo)` branch), is **removed in M21** (owner 2026-11-03, spec FR-D5
retired): the shell has the same three entries for every account.

Below 768px (`useIsPhone`, `client/src/lib/media.ts`) the same set becomes a
bottom tab bar — Watch Now · Browse · My List · More — with Schedule at the
top of the "More" sheet above the account items, and the toolbar collapsed to
the mark plus a search control that expands inline. The tab bar stays at four
tabs: a fifth crowds them at phone widths, and the sheet is the design's own
"one more tap" answer. That branch is JavaScript rather than `hidden md:flex`
because the two are different elements, and rendering both would put a second
`<nav>`, a second search field and a duplicate set of account links into the
accessibility tree on every page. The player renders outside the shell and has
no chrome at all.

**Schedule shows a three-day window** (`pages/Schedule.tsx`, owner
2026-09-17; dated 2026-10-04). On the current season the API answers with
**dated days** — Monday of this week through six days past today, seven to
thirteen `ScheduleDay`s each carrying its local `date` — and on a browse
with the seven undated weekdays; the page renders three of those days at a
time, starting on today: `DayWindow` holds
the chevrons and the three `DayColumn`s, and the row of column headings, with
an arrow at each end, *is* the day-and-date bar (a `role="group"` labelled
"Days shown"). The state it keeps is an **offset from today**, not a start
index: the zone arrives with the response, so today is unknown on the first
render, and an offset lets the window land on today the moment the answer does
and follow it across midnight with the existing one-minute tick (`useToday`,
which reads today's date in the schedule's zone via `todayInTimezone`). Today
is the index of the day whose `date` equals that string — a date, never a
weekday, so on a Sunday the columns after today are next week's, from the
server's own range. The offset is clamped so the window never runs
off either end of the days the server sent. Headings come from `dayLabel` in
`lib/schedule.ts`, which reads the server's `YYYY-MM-DD` as a civil date at
noon UTC and composes "17 Sep" rather than formatting whole because `en-GB`
spells this month "Sept". Season prev/next is a different axis and is
untouched — and **only the live season's grid gets dates and a today**,
because only the current view's days carry a `date`; the client no longer
repeats the server's season arithmetic. A browse shows weekday names alone and
opens on Monday, because there is no today in a season that is over. Home's
"This week" shelf (`appointments`) reads the same response and takes the days
dated today or later, in date order — today plus six, so each weekday once
and never one that has already gone. Search's and Home's season listings
(`seasonResults`, `seasonShows`) read `days`, `unscheduled` and `ended`. The
room three columns buy (~350px against 158px) goes into the
rows: the whole title, never clamped, a 15px air time, a 56px key visual, and
for a followed show a quiet left rule with an `sr-only` "On your list" (ember
until M22, teal since T13, as is today's heading and its "Today" chip).

Tokens live in `client/src/index.css` (`:root` for the `--arc-*` values,
`@theme inline` for the Tailwind namespaces) per the design handoff in
`design/arc-design/design_handoff_arc_apple_tv/README.md`: a blue-black
window with translucent-white surfaces, 0.5px hairlines, radii named for what
they belong to, the `rise` and `arcpulse` keyframes and a reduced-motion rule.
Two rules are load-bearing: the arc gradient (`--arc-progress`) marks season
progress in My List and nothing else — playback progress is plain white — and
`--arc-accent` / `--arc-accent-contrast` survive only as transitional aliases
for pages not yet restyled. A primary action is `--arc-action` (white), a
focus ring is `--arc-focus`.

**Artwork is never cropped past recognition.** Anime's native art is a 2:3
poster, and the two frames that are wider than they are tall pick what to put
in them by the *shape* of the picture, not only by its presence:

- The hero (`ui/HeroFrame.tsx`) is **always 21:9** — one fixed frame, so Watch
  Now's carousel does not change height between slides (owner, 2026-09-12).
  It fills the frame with the show's wide art **only if its natural ratio is
  ≤ 2.6** (a 16:9 backdrop loses a little off the top and bottom; a ~4.75:1
  AniList strip would lose half of itself); otherwise the poster treatment
  below, using that art itself as the wash ground when the show has no poster.
  With none at all it is the poster treatment as well.
- The 16:9 episode card on Home (`EpisodeArt`, in `pages/home/EpisodeCards.tsx` since M22) takes
  the episode's `still_url`; failing that the show's wide art **only if its
  natural ratio is ≤ 2.2** — the same rule one size down, with a tighter
  threshold because the frame is narrower (owner, 2026-09-12); failing that,
  the poster treatment.
- **"The show's wide art" is `backdrop_url` first, then `banner_url`**
  (`heroArt` / `bannerArt` in `lib/anime.ts`; owner, 2026-09-13). TMDB's
  backdrop is 16:9 and passes both tests; AniList's banner is a 1900×400 strip
  and passes neither, so a show whose only wide art is a banner renders the
  poster treatment however it arrived. The fallback stays for the deployment
  with no TMDB key and for the row the enrichment has not reached yet.

**The wash is the last resort, not the first frame** (owner, 2026-09-13, in
Safari on production: "semi-transparent posters", flickering on every rotation
of a season where every show has a backdrop). Shape used to be measured per
frame and kept in that frame's own state, so each of Home's six slides
began at "shape unknown" — the wash — and swapped to the picture a moment
later. Three rules, all in `ui/aspect.ts`, which owns everything a frame knows
about a picture it has not drawn:

1. **A known shape is never measured.** `heroArt(anime)` returns the url *and*
   its ratio — `16/9` when the art came from `backdrop_url`, null for a banner
   — and `HeroFrame` takes it as `bannerAspect`, filling the frame on the first
   render with no probe and no wash; the 16:9 card (`EpisodeArt`) reads the
   same pair against its own threshold. `trustedAspect` recognises TMDB's own
   CDN (`image.tmdb.org/t/p/…`) for a caller that passes a bare url. Nothing
   else is trusted: AniList serves the strip and the 2:3 cover from one host.
2. **A measured shape is remembered for the tab.** `rememberAspect` /
   `useKnownAspect` are a module-level `Map<url, ratio>` with subscribers, so a
   slide coming round again, a show page opening on art Home already
   measured, a card scrolled past and back, and a second visit to Home are all
   instant — no frame keeps a ratio in its own state any more. Home probes
   *every* slide's art once when the line-up is known (`HeroArtProbes`), not
   one rotation at a time.
3. **Only the unknown waits.** `ui/AspectProbe.tsx` renders an off-frame copy
   of the art and reports `Artwork`'s `onNaturalSize` into the store (from both
   the ref callback and `onLoad`, because Safari fires no `load` for an image
   that was already cached), and the poster treatment is what shows until it
   answers — so neither frame ever flashes a zoomed strip on its way to the
   right answer, and a probe that never answers leaves the wash rather than a
   blank frame.

On top of the shapes, the carousel warms **the next slide's** pixels one
interval ahead (`new Image().src`, the one image that slide's frame will
paint): knowing a picture's shape is not having it, and the swap itself was
otherwise a moment of empty frame. One slide, not all six.

The **poster treatment** is one component (`ui/PosterWash.tsx`), shared by
both: the poster blurred (40 px, scale 1.15, brightness 0.5, saturate 1.2) and
scrimmed to fill the frame as a colour wash — a ground, not a picture, so its
resolution stops mattering — with the crisp poster laid over it at its own 2:3
ratio. A poster is never scaled up to fill a wide frame.

The reduced-motion rule in `index.css` turns off every CSS animation and
transition, but it cannot reach movement driven by a timer. Anything that
advances itself asks `usePrefersReducedMotion` (`client/src/lib/media.ts`,
alongside `useIsPhone`) and simply never starts the timer. Since M22 T15
nothing on Home does: the season hero lost its 8 s rotation to match the
next-episode hero.

**A shelf (`ui/Shelf.tsx`) can be scrolled with whatever is in the viewer's
hand.** The strip keeps its hidden scrollbar and its mandatory snap points, and
gains two things for a mouse (owner, 2026-09-13): a **drag** — pointer events,
`pointerType === 'mouse'` only, so touch and pen keep the platform's own
scrolling and inertia — where 6 px of travel is the line between a drag and a
click, the click that ends a real drag is swallowed once in the capture phase
so a card is not followed by accident, the cursor is `grab`/`grabbing` while
the content overflows, and scroll-snap is turned off inline for the duration
(mandatory snap fights a live drag) so the rail settles on a tile at release,
and `dragstart` is refused on the scroller — the tiles are links wrapping
images, so a few pixels in Chrome started an HTML5 drag and cancelled the
pointer, which killed the gesture before it began (owner, in Chrome, the same
day); one handler on the strip rather than `draggable={false}` on every tile;
and **edge arrows**, the shared `GLASS_CIRCLE` from `styles.ts` — the same
control as the hero's ‹ › — laid over the ends of the strip, each rendered only
when there is rail in that direction (a `scroll` listener and a
`ResizeObserver`, one measurement per frame), raised on hover or `focus-within`
and only under `@media (hover: hover)`, never on a phone. An arrow moves 90 %
of the visible width, smoothly. Both arrows are `position: absolute` over the
strip, so nothing on the page moves when they appear.

### Client shell and design tokens (M22)

Owner 2026-12-25: every page redesigned from an approved mock, motion
required (spec §5, "Motion"). Client only, except the additive `GET
/api/home` fields of §5b.

- **Tokens** (`client/src/index.css`, `:root`, mapped through `@theme
  inline`): `--arc-ground #0A0F0D`, `--arc-surface #111916`, `--arc-raised
  #17211D`, `--arc-hairline rgba(255,255,255,.07)`, `--arc-hairline-strong
  rgba(255,255,255,.12)`, `--arc-text #E8EEEB`, `--arc-muted #9BA8A2`,
  `--arc-soft #C9D3CE`, `--arc-accent #2FD6C3`, `--arc-on-accent #06211E`,
  `--arc-deep #0B6E6E`, `--arc-amber #F5C451`; `--font-display` (Sora) and
  `--font-ui` (Inter, then the system stack). Contrast on the new ground:
  muted about 7.9:1, accent about 10:1, on-accent on accent about 9:1.
  Also `--arc-accent-bright`, `--arc-accent-wash`, `--arc-amber-wash`,
  `--arc-glass` (the floating bars), `--arc-glass-raised` (white at 9 %,
  the glass pills, round arrows and chips), `--arc-ok/warn/error` and
  `--arc-scrim`. Pages use them through the Tailwind names (`text-soft`,
  `bg-surface`, `border-hairline-strong`, `outline-accent`, `bg-accent/7`
  …), not `var(--arc-…)`. The M15 names were aliases during the
  migration; **T15 moved every use onto these names and deleted the
  aliases** (and the unused `--arc-progress*`, `--arc-scrim-flat` and
  `progress-arc`); the PWA manifest, theme-color and installed icons moved
  from `#080b11` to the ground. The M15 rule that the arc gradient marked
  only season progress went with them.
- **Page width** (T15): one token, `--container-page: 1280px`
  (`max-w-page`), the mock's 1360 px wrap less its 40 px gutters, which
  the shell draws outside it. `Layout` caps the floating bar and every
  page at it; no page sets its own width (text keeps its `66ch` measure,
  forms and dialogs their own).
- **Primitives as finished** (T15). Builders and utilities never set
  `position`: `CONTAINING_BLOCK` (`scale-100`) in the builders, and `lift`,
  `shimmer` and `skeleton-sweep` take `scale: 100% 100%`, so an
  absolutely placed host never depends on class order. `PAGE_TITLE`
  (Sora, `clamp(30px,5vw,40px)`, bold) and `SECTION_TITLE` (Sora 22 px,
  semibold) are the one heading scale; only a hero's title is larger.
  `Chip` (state) takes a `title`; `PosterCard` and `LandscapeCard` take
  router `state` and an `aria-label`, `LandscapeCard` its own `art`, and
  Home's Continue and Ready cards are built on them. `Skeleton` shapes:
  `hero`, `tile` and `key` (rails), `grid` (`POSTER_GRID`, Search's
  columns), `row`, `text`; page-level empty states are `EmptyState`, and
  an admin sub-section's empty or loading line stays an inline sentence
  inside its card. Menus and popovers are the opaque surface, never glass.
  The focus ring is teal everywhere except on a light active pill (nav,
  `Segmented`, the tab bar), where it is the deep teal (5.1:1; teal is
  1.5:1 there).
- **Fonts.** Inter and Sora are **self-hosted and served same-origin**
  from `/assets/` (no third-party request; Arc has no CSP, so none changes;
  adding one is a separate follow-up). The files come from the
  `@fontsource-variable/inter` and `@fontsource-variable/sora` packages
  (spec §9), but their stylesheets are not imported (each declares every
  subset): `client/src/fonts.css` declares only the Latin variable face of
  each, pointing at the package's woff2, so the build emits and the PWA
  precache holds exactly two font files (about 48 KB and 34 KB) and
  `pwa.ts` needs no change. `font-display: swap`, each family followed by
  a metric-matched Arial fallback face (`size-adjust` and ascent/descent
  overrides measured from the woff2 files) against layout shift. Headings
  (`h1`–`h3`) take `--font-display` from the base layer.
- **Motion layer** (the Motion library, `motion/react`, loaded through `LazyMotion` with the `domAnimation` feature set so the cost stays small; owner 2026-12-25, overruling the first CSS-only call). Motion drives what CSS does poorly: the nav pill's sliding indicator (a measured `x`, the pill taking the new item's size at once; `layoutId` would need `domMax`), the hero's cross-fade and staggered text (`AnimatePresence`), list entrances and exits, springs on press and lift, the player's controls sliding in and out, and the countdown ring; `MotionConfig reducedMotion="user"` turns it off for a viewer who asks. Simple hover and press states and the tokens below stay CSS. Duration tokens `--dur-1 120ms`,
  `--dur-2 200ms`, `--dur-3 320ms`, easings `--ease-arc` (exists) and
  `--ease-out-quint`. Keyframes and utilities: `animate-rise` (exists),
  `animate-fade`, `stagger` (a `--i` custom property, `animation-delay:
  calc(min(var(--i), 6) * 40ms)`, fill `both`), `shimmer` (a gradient
  pseudo-element moved by `translateX`, for arriving bars), `press`
  (`active:scale-[.97]`), `lift` (`translateY(-2px) scale(1.02)` with the
  shadow on an opacity-faded pseudo-element, so no shadow is animated),
  `skeleton-sweep`. Progress bars draw with `transform: scaleX(value)` from
  the left and animate to their value. **Rules:** only transform and
  opacity animate; no entrance animation on the first paint of content
  that came from cache (the hero image shows at once and only its text
  staggers, all within 320 ms); the existing global `prefers-reduced-motion`
  rule stays, and JS-driven motion reads `useReducedMotion()` in the new
  `client/src/lib/motion.ts` (the existing `matchMedia` subscription of
  `lib/media.ts`, re-exported so there is one source; alongside the Motion
  presets on the same tokens, `staggerStyle(i)`, `progressStyle(v)`,
  `withViewTransition` and `navigateWithTransition`). The provider is
  `MotionProvider` (`components/ui/motion.tsx`), mounted once in
  `main.tsx`: `LazyMotion features={domAnimation} strict` (so components
  use `m.*`) inside `MotionConfig reducedMotion="user"`; because the
  library's "user" mode still fades opacity and the spec asks for no
  motion at all, the provider also skips animations under reduced motion:
  `MotionConfig skipAnimations` (read when an element mounts, so first
  mount is covered) plus `MotionGlobalConfig.skipAnimations` (read when an
  animation starts, for elements mounted before the setting changed); an
  animation already running finishes on its own clock (no public API ends
  it; entrances are ≤ 320 ms). `domAnimation` has no layout
  animations (`layout`/`layoutId` need `domMax`), so a sliding indicator
  animates a measured `x` on the shared `indicatorTransition` (a 240 ms
  ease-out quint since T1b's fix, not a spring) instead
  of `layoutId`. **Tests — the contract for every component test**
  (`client/src/test/motionFrames.ts`): render inside `MotionProvider`, then
  `await flushMotion()`; afterwards every Motion animation started so far
  is at its end value and every exiting element has unmounted; flush again
  after any interaction that starts one. How: `test/setup.ts` sets
  `MotionGlobalConfig.skipAnimations = true`, and `motionFrames.ts`
  (imported before `motion/react`) hands Motion's frame batcher a
  `requestAnimationFrame` that runs each frame in a microtask (a
  synchronous one strands jobs, because Motion wakes its loop before
  queueing the job), then restores the real one so app code is untouched;
  `flushMotion` waits inside `act` a turn at a time until no Motion frame
  is pending (fake timers are advanced instead). Without `MotionProvider`,
  `m.*` has no features and stays at its `initial` style.
  `test/matchMedia.ts` installs a live `matchMedia` stub (every query
  false until `setMediaQuery`/`setReducedMotion`).
- **Page transitions** (as built in T2, POP guard in its fix round).
  The View Transitions API through React Router 7, wired in one place,
  `withRouteTransitions(router)` in `app/router.tsx`, in two halves.
  *Asking*: it wraps `router.navigate`, which every `<Link>` and
  `navigate()` goes through, and asks for `viewTransition` when
  `routeTransitionFor(from, to)` says yes, so every page's links cross-fade
  without opting in; `replace`, `state` and the rest pass through, a
  caller's own `viewTransition` is left to it, and history steps
  (`navigate(-1)`) pass through untouched. *Guarding*: react-router also
  starts transitions by itself on a POP (Back, Forward, `navigate(-1)`) —
  it remembers per pathname every path a transition left from (in
  `sessionStorage`) and replays one whenever the destination has any such
  record — so the wrapper also wraps `router.subscribe` (how
  `RouterProvider` learns of a transition) and strips `viewTransitionOpts`
  from any update the rules refuse. The rules are therefore absolute, POP
  and a caller's own request included: no transition where there is no
  `document.startViewTransition` (jsdom, Safari before 18; same-document
  transitions need iPadOS 18), under reduced motion, into or out of the
  Player (`/watch/…`), or when the path does not change (a search being
  refined). Back and Forward between two ordinary pages do fade when
  react-router offers it. `::view-transition-old/new(root)` is a 200 ms
  cross-fade with a 6 px rise; the top bar and the phone tab bar carry
  their own `view-transition-name` (`arc-top-bar`, `arc-tab-bar`) so they
  hold still while the page changes. Where view transitions are missing,
  each new route plays the CSS `animate-rise` once instead.
- **Shell** (`components/Layout.tsx`, as built in T2). Wide screens (768 px
  and up): a sticky, **floating glass top bar** (`GLASS_BAR`, round, 64 px,
  12 px under the safe-area top, the same `max-w-page` width as the content; the
  strip around it is transparent to the pointer) holding the logo (a link
  named "Arc — Home"), from 1024 px a pill search field (searchbox
  "Search", placeholder "Search every show"; the 300 ms debounce to
  `/search?q=…`, replacing while on Search) — between 768 and 1023 px a
  44 px search button instead, which opens the field over the bar as on a
  phone (focus moves in; Cancel or Escape closes it and returns focus to the
  button; `useIsLarge`, `lib/media.ts`) — the segmented nav **Home · Schedule · My list** (real links in
  `<nav aria-label="Main">`, `aria-current="page"`, one tab stop with
  arrows/Home/End moving focus and Enter following, the light pill a
  `SlidingIndicator`), for an admin the amber **brake chip**
  (`role="status"`, "Acquisition paused" / "Acquisition held (disk)", shown
  as "Paused" / "Held" below 1280 px while a screen reader hears the whole
  phrase), the **downloads icon** (a link to `/downloads`, only where
  FR-S9 can keep files; a count badge while episodes are queued, preparing
  or downloading on this device, from the download manager's snapshot —
  `useDownloadsInFlight` in `offline/useDownloads.ts`; the count is in the
  link's name, the badge is `aria-hidden`), and the **avatar**
  (`aria-haspopup="dialog"`). The avatar opens the **account sheet**, a
  dialog named "Account": the email, MyAnimeList, Recommendations, Review
  (with the pending count), Admin (admins only), the brake chip again
  above **Log out**. Opening focuses the first row; arrows/Home/End move
  and wrap; Escape closes and returns focus to the avatar, as does a click
  outside on something that does not take focus itself; tabbing out of the
  wide popover closes it. Wide: a popover under the avatar (opaque, no
  second blur inside the blurred bar). Below 768 px: a compact bar (logo, a
  search button that opens the field over the bar with Cancel, the brake
  chip, the avatar) and the floating `PillTabBar` (also "Main") **Home ·
  Schedule · My list · Offline** (Search in Offline's place where FR-S9
  cannot keep files); the account sheet is a modal bottom sheet
  (`aria-modal`, focus trapped, scrim and Close), portalled to `<body>`
  because the bar's `backdrop-filter` would contain a `fixed` child. Both
  shapes enter and leave with Motion (`AnimatePresence`), none under
  reduced motion. Content is padded so the tab bar never covers the last
  row (104 px plus the safe-area bottom). Every tappable thing in the shell
  is at least 44 px (nav links, logo link, icon buttons, avatar, sheet
  rows — 48 px on a phone — Cancel, the offline line's link), since iPads
  get the wide bar. The install hint stays under the
  bar on Home and the offline line at the top of every page but Downloads.
  Account (change password, FR-E4) is the sheet's last place (after Admin
  for an admin), linking to `/account` (as built in T11).
- **Auth and account pages** (as built in T11; spec FR-E1–FR-E4). Public,
  outside the layout, each with its own error boundary: `/login`,
  `/invite/:token`, `/forgot-password`, `/reset-password/:token` and the
  bare `/reset-password`; `/account` sits inside the layout behind the
  session. All of them share `AuthShell` (the card) and its `Field` (a real
  label, the shared input, a hint, and `aria-describedby` naming the hint
  and the error the field is the subject of, with `aria-invalid`); focus
  moves to the field an error is about; submit is disabled while in flight;
  Enter submits. **Login** asks `GET /api/auth/options` and shows "Forgot
  password?" (to `/forgot-password`) only when `password_reset_email` is
  true, the line "Forgot your password? Ask the admin for a reset link." when
  it is false, and neither until it has answered. **Forgot** has one field;
  after a 202 it shows one fixed sentence written in the client (never read
  from the response, so nothing on screen can differ by address); a 429 says
  when to try again (seconds, or minutes rounded up past 90 s); with email
  off it shows the "ask the admin" line instead of the form. **Reset** reads
  the token from the route once into component state and immediately calls
  `history.replaceState(history.state, '', '/reset-password')` — straight on
  `history`, since a router navigation would re-match the route and drop the
  page holding the token — so the token leaves the address bar; it is never
  logged or put in a query string, and its check (`GET`) is never refetched
  by itself (`staleTime: Infinity`, no refetch on focus or reconnect, `gcTime
  0`). A 404 on the check or the submit shows the server's sentence with
  "Ask for a new link" (or the "ask the admin" line with email off); any
  other failure says the link could not be checked, not that it is dead. The
  new password follows the invite's rule and messages client-side (10..128,
  "Passwords do not match."), a 422 shows the server's rule on the field, and
  success sets `me` and goes Home. A reload lands on the bare
  `/reset-password`, which says to open the link from the email again.
  **Account** changes the password (`current`, `new`, confirm; a hidden
  `username` field for password managers): 400 on the current field, 422 on
  the new one, 429 with the wait, and on success a status line saying every
  other device was signed out and this one stays.
- **Home as built (M22 T7; spec FR-W1 as amended, FR-W6, FR-A14,
  FR-A17).** `pages/Home.tsx` keeps the data (the four shared caches), the
  season-recommendation logic, the failure banner (`FailureBanner`, with the
  outbox rows) and the footer (API line, TMDB attribution); the new pieces
  live in `pages/home/`: `episodes.ts` (the `EpisodeItem` shape, play state
  and names), `EpisodeCards.tsx` (`ContinueCard`: 16:9, `EpisodeArt`'s
  still → backdrop → poster-wash rule, a play mark and a `ProgressBar`;
  `ReadyCard`: the 2:3 poster with a solid badge — "Rewatch" amber, "E7 new"
  teal for an episode in `new_this_week`, "E7" dark — both real links to
  `/watch/:id` carrying the FR-A14 demand state, named "Resume/Play <show>
  episode <n>"), `NextHero.tsx`, `airing.ts` + `AiringList.tsx`, and
  `ArrivingPanel.tsx`. **Hero:** the first of Continue watching, else Ready
  to watch, up to four candidates; region "Your next episode"; picture =
  backdrop, else the episode still, else a banner measured to fit, else the
  poster on a gradient ground (never a blurred wash, since its chips and
  "Show page" pill are glass); chips score (`average_score`/10), "Episode n",
  length, a state chip ("Ready in 1080p", "On this device", "Arriving",
  "Fetched when you press play") and "Rewatch"; Play is "Resume/Play episode
  n" to `/watch/:id` with the same demand state; the strip (group "Up next",
  buttons with `aria-current`) sits beside the text from `xl` and as small
  thumbnails at the frame's top right below it. Picking cross-fades two
  `AnimatePresence` layers keyed by episode (picture and text; `crossFade`;
  a leaving layer is `aria-hidden` and `inert`); no auto-rotation. With
  nothing to watch the season hero (`SeasonHero`, `HeroFrame`, its chevrons,
  dots; since T15 no rotation either, only ‹ › and the dots move it) takes the frame, and the
  visible "Home" heading stays for a page with neither. **Rails:**
  Continue watching, Ready to watch, a row of Airing this week (a list, one
  availability chip per row from `airing.availability`: Watched, Ready —
  the episode is `ready` in one of the payload's episode lists — Arriving —
  it is in `arriving` — or "Airs Fri 18:00" for a slot with `watched: null`;
  an aired slot that is neither here nor coming gets no chip) beside the
  Arriving now panel (absent when `arriving` is empty or missing; rows show
  the phase in words, a `ProgressBar variant="arriving"` while downloading
  or preparing — no value when the share is unknown — none while searching,
  seeders while downloading, "On demand"/"Kept" chips, and "2 of 3 on
  demand · 1 of 5 kept" from `demand`/`keep`, a count of 0 left out, a cap
  of 0 said as "2 on demand"), Catch up and Picked for you (`PosterCard`s:
  the season recommendations, then the rest of the run's picks; only what
  the hero does not show when the season is the hero). **Refresh:**
  `useHome` refetches every 30 s (`ARRIVING_REFRESH_MS`) only while an
  arriving row is downloading or preparing (`hasMovingArrival`); otherwise
  the episode-state events (§5.9) are the only refresh, as before.
  **Motion:** every rail, the airing list and the panel use `Stagger` with
  `useEntrance` (cached first paint appears at once); the hero's picture is
  never animated in, its text staggers only after first paint or a pick;
  the skeleton is the page's shape (hero, two rails, list and panel).
  `backdrop-filter` only on the floating bars and the player's pills, blur
  ≤ 20 px, never two blurred layers stacked over a playing video (the iPad's
  main performance risk).
- **Show page** (as built in T8; client only, no request, route or
  accessible-name change). The header is one rounded card: the backdrop
  (banner, else TMDB backdrop, else a 40 px blur wash of the poster, an
  `aria-hidden` layer `data-hero-layer` behind everything, replacing the M15
  21:9 frame) with the crisp poster card always beside the Sora title, an
  eyebrow (format · status), genre and rewatch `Chip`s, the meta line, the
  synopsis and the pills (Play next teal, list status, score, Rewatch,
  Prepare for a trip, Keep files). Episodes are one `CARD_CLASS` list in a
  `Stagger` (entrance only when the show arrives after the first paint,
  `useEntrance`): a decorative two-digit number column, the still with an
  amber `ProgressBar` while in flight (a teal line once watched), the title
  (its link name still `N. Title`: the number is an `sr-only` prefix), a
  sub-line, a state `Chip` (tone from the state: ready teal, watched quiet,
  in flight `arriving`, airs tonight `airing`, not aired / resting / searching
  `soon`, failed or unavailable `failed`) plus a `demand` chip on a demanded
  row, then the actions (a decorative Play pill on a ready row — teal on the
  offered episode — the row's title link carrying the click; the fetch-and-play
  link, the offline control, Watched, ⋯ and the ✕ withdraw). Side cards
  (`SideCard`): on this device (downloads of this show), asked for on demand,
  and the next season. The Change release sheet is portalled to `body` (every
  row is a stacking context) and is a bottom sheet on a phone; menus are
  opaque, unblurred. The trip panel uses `Chip`s and `ProgressBar`s.
- **Primitives** (`components/ui/*`, every M15 export keeps its name and
  props; as built in T1b): `Button` (variants `primary` teal, `secondary`
  glass, `ghost`, plus the M15 `chip` and `danger`; `size` sm/md/lg;
  `iconLeft`/`iconRight`; `pressed`), `IconButton` (round, ≥ 44px,
  required `label`, glass/solid/ghost/primary, an `aria-hidden` badge),
  `Chip` in two roles — without `tone` the M15 filter toggle (44px,
  `aria-pressed`), with `tone` a 28/30px state label `<span>` that always
  carries words (`ready`, `arriving` with a shimmer, `airing`, `soon`,
  `watched`, `failed`, `on-device`, `demand`, `rewatch`, `neutral`) —
  `Segmented` (light pill sliding under the chosen segment, roving tab stop,
  arrow/Home/End choose), `PillTabBar` (phone tab bar of real links,
  `aria-current="page"`, arrows move focus only, safe-area insets, the same
  sliding pill), `GlassBar` (the floating glass material), `ProgressBar`
  (`role="progressbar"` 0–100, clamped, `null` = unknown; a Motion
  `scaleX` fill that grows on mount unless `grow={false}`; `arriving`
  shimmer), `PosterCard` (2:3 link, badge, title on the art, `lift`),
  `LandscapeCard` (16:9 link, play mark, decorative progress), `Rail`
  (the restyled `Shelf`, which stays exported as an alias; drag and arrows
  kept; optional `stagger`), `SideCard` (a region named by its heading, or
  one link), `Avatar`, `Skeleton` (`skeleton-sweep`), and `Stagger` (wraps
  each child in an `m.*` item entering with `staggerChild`;
  `AnimatePresence initial={appear}` so a cached first paint shows at once
  while later items still enter). Class builders for links in `styles.ts`
  (`buttonClass`, `iconButtonClass`, `chipClass`, `chipToneClass`,
  `GLASS_BAR`, `CARD_CLASS`). **Sliding indicator technique**
  (`SlidingIndicator`): the active item (`data-indicator-item`) is measured
  by `offset*` against an inner `relative` track in a passive effect (a
  parent's ref is not attached yet in its children's layout effects), again
  on `ResizeObserver` and when items are added (`MutationObserver`). The
  pill is one kept element: it takes the new item's size at once and
  animates only `x` on `indicatorTransition` (240 ms ease-out quint), so its
  round ends never squash and a change mid-slide continues from where it
  is. Reduced motion: a plain element at its place, no frame. No
  measurement: no pill; the track's `data-indicator-measured` attribute
  tells the active item (a `group-data-*` class) whether to keep its own
  fill. Label ink swaps 40 ms in with zero duration (`INDICATOR_INK_SWAP`),
  when the pill has covered ~60 % of its travel. Hover brightens through an
  overlay's opacity (`HOVER_SHEEN`), press scales 0.97 only under
  `motion-safe`. **No class builder sets `position`**: a host's own
  decoration (hover sheet, badge, shimmer) gets its containing block from
  `CONTAINING_BLOCK` (`scale-100`: `scale` other than `none` establishes one
  without touching `position`), so a caller's `absolute`/`fixed`/`sticky`
  never depends on Tailwind's class order.
- **Home** hero: two stacked layers with opacity transitions keyed by the
  item id (the next episode; spec FR-W1). **Player** chrome fades and
  slides 8 px; the "Next in N s" ring is an SVG circle whose
  `stroke-dashoffset` is driven by a CSS animation of the countdown's
  length — the one non-transform property, on a 40 px element.
- **Tests stay deterministic.** Vitest runs with `css: false`, so
  keyframes never run; timer-driven motion (indicator, countdown,
  cross-fade) is driven with `vi.useFakeTimers()`; `test/setup.ts` stubs
  `matchMedia` (reduced motion off; one test per JS-driven animation turns
  it on and expects the end state at once); jsdom has no
  `startViewTransition`, which exercises the fallback. Accessible names are
  kept verbatim except the renames the navigation decision makes ("Watch
  Now" → "Home"), which their task updates and lists.

### Installable web app (M18)

Arc installs to an iPad's or iPhone's Home Screen and opens full screen,
without Safari's chrome (spec FR-U1, owner 2026-10-04). Client only; the
server is unchanged. `vite-plugin-pwa` generates the manifest and a Workbox
service worker at build time; the options live in `client/src/lib/pwa.ts`
(not inline in `vite.config.ts`) so `pwa.test.ts` can hold them to their rule.

- **The worker is the app shell and nothing else.** It precaches the build
  (`**/*.{js,css,html,svg,png,woff2}`: `index.html`, the hashed `/assets/*`
  bundles including the hls.js chunk, the icons and the logo,
  `manifest.webmanifest`, `registerSW.js`; about 1.6 MB) and has exactly one
  runtime route: page navigations whose path is not under `/api` or `/media`.
  **It never answers or caches `/api/*` (the event stream and the MAL OAuth
  callback included) or `/media/*`.** Those fetches pass straight through to
  the network as if there were no worker: API data held by a worker is a
  second, disagreeing copy of the server's state; media is per-user
  authorised (`Cache-Control: private`) and a ranged request answered by a
  worker is slower than one answered by the network. Offline data, if it ever
  comes, lives in IndexedDB, not in the worker.
- **Navigations are network-first with a 3 s timeout**, falling back to the
  precached `index.html` only when the network cannot answer (offline, a
  captive portal). The response is never stored (`cacheableResponse:
  {statuses: [599]}`): a runtime copy of a newer `index.html` would name
  hashed assets the active worker has not precached. `navigateFallback` is
  `null` and `directoryIndex` is `null`, so neither the precache nor a
  catch-all navigation route can answer `/` from the old build. A plain
  `navigateFallback` serves the previous build on the first load after every
  deploy; the sibling project this configuration is ported from (Audiosey)
  hit that three times, as stale install meta tags, an update that needed two
  launches, and a link opened by a build that lacked its route.
- **Updates never reload the page.** `registerType: 'prompt'` with no prompt
  UI: a new worker installs in the background and waits; it takes over on the
  next launch. Because navigations go to the network, an online launch shows
  the new build at once. What lands on the second launch is the new worker,
  i.e. the new offline shell. `autoUpdate` would reload mid-episode.
- **Not under `vite dev`** (`devOptions.enabled: false`); `make dev` is
  unchanged. The build emits `dist/sw.js`, `dist/workbox-<hash>.js`,
  `dist/manifest.webmanifest` and `dist/registerSW.js` at the root, not under
  `/assets/`. Caddy's catch-all serves them with `Cache-Control: no-cache`, so
  a browser revalidates `sw.js` and discovers an update; no Caddyfile change.
- **Manifest:** name and short name "Arc", `display: standalone`, `start_url`
  and `scope` `/`, theme and background `#080b11`, and **no `orientation`**:
  episodes are watched in landscape. Icons 192, 512 and a maskable 512, plus
  the 180 px `apple-touch-icon`, all **opaque** on `#080b11` (iOS paints
  transparency black and adds its own corner mask). `scripts/make-pwa-icons.sh`
  makes them from `client/public/icon-512.png` with ffmpeg; the browser-tab
  favicons keep their alpha.
- **iOS notes** (`client/index.html`): `viewport-fit=cover`, so the app draws
  edge to edge and the shell and the Player pad themselves with
  `env(safe-area-inset-*)` (zero in a browser tab); the toolbar and main
  column take `max(gutter, inset)` on each side, the Player's top bar, control
  bar and end-of-episode card clear the home indicator.
  `apple-mobile-web-app-status-bar-style` is `default`, **not**
  `black-translucent`: the translucent style lays the page out one status bar
  short and bottom-anchored chrome floats or is cut off. iOS reads these at
  install time, so changing them means adding the app to the Home Screen
  again.
- **Install hint** (`components/InstallHint.tsx`, `lib/install.ts`): one quiet
  line above Home for Safari or Chrome on an iPad or iPhone that is not
  yet running standalone, with that browser's own Share → Add to Home Screen
  steps (iPadOS reports itself as a Mac; `maxTouchPoints > 1` gives it away).
  A ✕ dismisses it for that browser (`localStorage`
  `arc:install-hint-dismissed`, wrapped in try/catch). Never on a desktop, in
  another iOS browser, or in the installed app.
- **Touch at desktop widths.** An iPad is `md` and up with a coarse pointer, so
  the 36 px glass circles (hero and Schedule chevrons), the avatar and the
  Player's icon buttons grow to 44 px under `pointer-coarse`. The Player's
  control bar already comes back on a tap (§5.4a); shelf arrows stay hover-only
  because a finger swipes the strip.

## 4. Data model (tables)

| Table | Key columns |
|---|---|
| `users` | id, email (unique on lower(email)), password_hash, role, is_active, timezone, created_at. M16's `is_demo` flag is **dropped in M21** (T9's revision `91b56c5bdf4a`; its downgrade re-adds it NOT NULL with `server_default false`, and no row is deleted — the demo user was removed from production on 2026-10-15); spec FR-D5 retired 2026-11-03 |
| `invites` | id, token_hash, email (optional), created_by (SET NULL), created_at, expires_at, used_at, **sent_at** (TIMESTAMPTZ NULL, **M22** T5, spec FR-E3: when the `invite_email` job sent the link; an emailed invite is created with an unusable placeholder hash and the job mints the real token, §7), **emailed** (BOOLEAN NOT NULL DEFAULT false, M22 T5: the admin asked for it to be emailed; with `sent_at` null it reads "not sent", the job still waiting or failed for good) |
| `sessions` | id (opaque token hash), user_id, expires_at, user_agent |
| `password_resets` | **M22** T5 (spec FR-E2, FR-E3; `models/user.py::PasswordReset`): id, user_id (FK users CASCADE, indexed), token_hash (String(64), unique, **nullable** — null until the email job mints it, §7), created_at, expires_at, used_at (NULL until claimed), revoked_at (NULL until made dead by a newer link, a use of another, a password change or a deactivation — kept apart from `expires_at` so an unsent emailed link whose lifetime ran out while its job waited can be re-minted with a full lifetime, while a revoked one never is), sent_at (NULL until the email went out), created_by (FK users SET NULL, indexed so deleting an account does not scan; null = self-service), delivery (`email` \| `link`, varchar enum `ResetDelivery`). Revision `48d8ce63ddee`, one revision with `invites.sent_at`. Written by `services/auth/reset.py` and by the `password_reset_email` job (which mints and stamps `sent_at`). Revocation (`expire_open_resets`): an admin making a link (either delivery), using a link, changing the password and deactivating the account revoke every other unused row; a self-service request revokes only earlier self-service rows (`created_by` null), never an admin's (spec FR-E2, fix round 1) |
| `anime` | id (internal identity PK), anilist_id (unique, nullable), mal_id (unique, nullable), summary_source / detail_source (anilist|mal), title_romaji, title_english, title_native, synonyms (JSONB), description (AniList HTML, stripped on output), format, episodes, status, season, season_year, cover_url, cover_large_url (AniList `coverImage.extraLarge`, a *summary* column; null on a MAL-filled row, whose biggest picture is 230 px), banner_url (AniList's 4.75:1 strip), backdrop_url (TMDB's 16:9 backdrop — **only** the TMDB enrichment ever writes it, §5.8, and it is what the 21:9 heroes and 16:9 cards prefer; null until the enrichment reaches the row), genres (array), tags (JSONB), studio, credits (JSONB `[{role, name}]`, studio first then Director / Series Composition / Character Design / Music / Original Creator from AniList staff; studio-only from MAL), relations (JSONB, anime-only), next_airing (JSONB), refreshed_at, popularity, average_score |
| `episodes` | id, anime_id, number, title, still_url (AniList `streamingEpisodes.thumbnail`; title and still are both written **only where null**, so a confirmed manual title survives every refresh), air_at, air_at_estimated (true when synthesised from a MAL broadcast slot), state (enum, §6 of spec), state_changed_at, unavailable_reason, last_search_at / last_search_forms / last_search_results (FR-A7, 2026-09-14: when `search_release` last asked Nyaa about this episode, how many query forms ran and how many distinct releases they returned between them *before* the filter — smallints, nullable, no backfill, written on every attempt that reaches Nyaa and never cleared. Three columns rather than a blob because all three are rendered on one line of the show page, and because "6 forms, 0 results" is what separates a query that matches nothing from a filter that keeps nothing) |
| `media_files` | id, episode_id (nullable until matched), path (unique), size (BIGINT), parsed (JSONB), match_confidence, match_candidates (JSONB), review_state, llm_suggestion (JSONB), created_at |
| `renditions` | id, episode_id (unique), dir, playlist_path (`index.m3u8` for a transcode, `video.m3u8` for a remux), duration, width, height, subtitle_lang, audio_lang, ready_at, kind (VARCHAR(16) NOT NULL DEFAULT `'transcode'`; `remux` since M20 — how it was made, §5.3c), text_subtitles (BOOL NOT NULL DEFAULT false; a WebVTT track `subs.vtt` is in the directory and served as an HLS subtitle rendition; never true for a transcode) |
| `offline_copies` | episode_id (PK, FK CASCADE), state (`queued` \| `preparing` \| `ready` \| `failed`, varchar enum, default `queued`), size (BIGINT), etag (the strong validator the media route answers with, `"<size hex>-<mtime_ns hex>"`, stored so a device can later say which copy it holds), codec (`h264` \| `hevc`), height, crf, audio_bitrate, settings_key (16-hex sha256 over codec/height/CRF/preset/audio bitrate/languages — what the copy was made with), media_file_id (FK SET NULL, the source it was made from), ready_at, last_served_at (touched by `GET /media/{id}/offline.mp4` at most every five minutes since M20 T8 — hourly before; the idle rule counts from it, else from ready_at, and retention's "copy being sent" hold reads it against a ten-minute window), error, redone_at (TIMESTAMPTZ NULL, M20.4, revision `8b6f2d4e1a73`: when the copy was last redone from a freshly fetched source — `redo-copies` or the encode's one automatic redo; set, that retry is spent, §5.4e Redo), sha256 (VARCHAR(64) NULL, owner 2026-10-30, revision `a7c2e4f9d1b3`: the finished file's SHA-256 in lower-case hex, computed by `offline_encode` in a worker thread (`copies.file_sha256`) after the file is published and before the row goes `ready`; null for copies made before — no backfill, the device then checks the length only — and cleared whenever the row is reset; published as `TripEpisodeOut.sha256` and `OfflineOut.sha256`; the confirmation's `copy_mismatch` compares against it, §5.4e). M19 T1 (FR-P6), revision `2abfab654407`, which also seeds `offline_idle_days`. **No path column**: the file is `DATA_DIR/offline/<episode_id>.mp4` (`media/names.offline_path_for`). No progress column: progress is the `offline_encode` job's payload |
| `list_entries` | user_id, anime_id (PK pair), status, progress, score, updated_at, updated_by (arc/mal), mal_synced_at, mal_dirty, activated_at (when the user first touched this show **in Arc** — FR-A9's dormancy stamp; null on a row a MyAnimeList import created and nobody has acted on since, write-once and never cleared, written only by `PUT /api/list/{id}`, the watch-completion path and `request_sample`, and never by any MAL path; since M21 never by a report made in rewatch mode either, FR-W7) |
| `watch_progress` | user_id, episode_id (PK pair), position_s, duration_s, completed, completed_at (set once: the first watch), unmarked_at (nullable; when the user last un-marked, never moving backwards — what an offline completion replayed later is judged against, FR-S8, owner 2026-10-05), updated_at, finished_at (TIMESTAMPTZ NULL, **M21** T1 revision `b1e5f2a8c4d0` (`watch_progress_finished_at`), spec FR-S4: the latest moment this user crossed the 90 % mark or marked the episode by hand, in **any** mode — stamped on every crossing that passes the live-duration guard, with a `greatest()` guard so a late replay never moves it back, and cleared by an un-mark (in a rewatch pass only when it is `>= rewatches.started_at`); backfilled `finished_at = completed_at WHERE completed`. It ends a demand (`finished_at >= wants.demanded_at`, §5.1a), counts a rewatch pass (`finished_at >= rewatches.started_at`, §5.5), is retention's watched anchor (§5.7) and is the time `GET /api/progress/completed` reports. A `pass` column or a `rewatch_progress` table was rejected: both need a row per pass, where one timestamp compared with the pass start answers the same question with no key change) |
| `rewatches` | **M21** T1 revision `c3a9d7e1f526` (`rewatches`; `models/tracking.py::Rewatch`, spec FR-W7): id, user_id (FK CASCADE), anime_id (FK CASCADE), started_at (NOT NULL), ended_at (NULL while open), end_reason (VARCHAR(16) NULL: `off` \| `finished`). Partial unique index `uq_rewatches_open (user_id, anime_id) WHERE ended_at IS NULL` — one open pass per user and show; `ix_rewatches_user_id_anime_id_started_at` serves "the pass open at time t for (user, show)" and, by its prefix, a user's passes; the reasons are `REWATCH_END_OFF` / `REWATCH_END_FINISHED` in `models/tracking.py`. Ended rows are **kept**, so an offline report is judged against the pass that was open when the device recorded it (FR-S8). No cursor column: the pass position is derived as the highest episode number with `finished_at >= started_at`. Written only by `services/playback/rewatch.py` |
| `walks` | **M21** T1 revision `d4f8b2c6e937` (`walks`; `Walk`, spec FR-A1): user_id + anime_id (PK pair, FK CASCADE), after_number (INT NOT NULL: where the look-ahead starts after a play — k−1 while episode k plays, k once it is finished), touched_at (TIMESTAMPTZ NOT NULL). Written only by `record_progress`, and only when the report's time is `>= touched_at` (an older replay does not move it). **Deleted** (`acquisition/walks.end_walk`, M21 T3) by the user's Arc-side status write to dropped, on hold or completed (`catalog.lists.set_list_entry`, only when the request changes the status; a MyAnimeList-side change deletes nothing), by FR-W5's auto-complete (`playback.progress._advance_list`), and by `rewatch.stop`/`finish` when it was touched at or after the pass's start; otherwise it lapses after D days. Stored, not derived from `watch_progress`, so the progress rows from before the deploy cannot start walks on long-dropped shows (walks start empty) |
| `show_pins` | user_id (FK CASCADE) + anime_id (FK CASCADE) (PK pair), created_at. A user's "Keep files" on a show (FR-T8, M20 T8, revision `911eca1dfc62`): delete after watching skips every episode of a show with **any** row here; only the floor eviction (§5.7) may still remove them. Written only by `services/pins.py` (`INSERT … ON CONFLICT DO NOTHING` / `DELETE`, both idempotent). No index beyond the key: a few rows per user, read whole once an hour |
| `mal_links` | user_id (PK), mal_username, access_token_enc, refresh_token_enc, expires_at, last_import_at |
| `mal_write_log` | id, user_id (CASCADE), anime_id (RESTRICT: audit rows must never be deleted by cache pruning), field, old_value, new_value (JSONB), cause (watch/manual/revert, plus `conflict` which is never a write), status (pending/ok/failed/skipped), error, created_at |
| `wants` | user_id, episode_id (PK pair), created_at, dropped_at, drop_reason, sample (bool, `false` by default — the want a user asked for by hand, "try episode 1" / FR-A8, rather than one the reconciler derived from their list; **no new rows since M21**, FR-A8 being folded into the demand — the column and `_sample_wants` go once the live rows have ended), trip (bool NOT NULL DEFAULT false, M19 T3, revision `811a128415cc` — true when the row exists **only** because of a trip, FR-A12: no window and no sample asked for it. **Rewritten by `compute_wants` on every run**, so it is the last reconciliation's answer; an episode whose live wants are all `trip` is *trip-only*, §5.4e), demanded_at (TIMESTAMPTZ NULL, M20 T4, revision `603a536051f9`: the user last pressed play on this episode before it was ready, FR-A14. **Since M21** (no schema change) the row is wanted unconditionally — any list status, progress, dormancy, slot cap or device holding — and never occupies a slot; it is *open* while live with no `watch_progress.finished_at >= demanded_at`, at most `demand_max_open` open per user, and it ends when finished (`_reconcile` **deletes** the row), when `greatest(demanded_at, watch_progress.updated_at) < now − D` (`_drop_stale`, FR-T2) or when `DELETE …/demand` sets it back to null; written only by `services/acquisition/demand.py`), kept_at (TIMESTAMPTZ NULL, **M22** T6, spec FR-A17: the user last pressed Keep offline on this episode while the server lacked it. Wanted unconditionally while open — no K slot, no device skip; at most `keep_max_open` open per user; ends when a `device_holdings` row of the user's for the episode has `reported_at >= kept_at` (cleared, and the row shelved `kept_on_device` unless something else wants it), when `watch_progress.finished_at >= kept_at` (deleted, as a finished demand), when `kept_at < now − D` (`_drop_stale`) or when `DELETE /api/episodes/{id}/keep` clears it; written only by `services/acquisition/keep.py`, §5.1a "M22 kept episodes"; revision `658851e3b349` (`wants_kept_at`), which also seeds `keep_max_open`) |
| `device_holdings` | user_id (FK users CASCADE), device_id (VARCHAR(36), the device's own UUIDv4 in canonical form — a label, never a path), episode_id (FK episodes CASCADE), reported_at (TIMESTAMPTZ NOT NULL). PK `(user_id, device_id, episode_id)`; index `ix_device_holdings_user_id_reported_at` (the reconciler's lookup and the TTL purge). M20 T4 (FR-A15), revision `603a536051f9`. The unwatched downloads one device reported, **replaced whole** on each `PUT /api/devices/{device_id}/holdings` (every row restamped, under an advisory lock on (user, device)); read by the reconciler's device skip for `DEVICE_HOLDING_DAYS` (14) after `reported_at` and no longer. Each report also deletes the user's rows older than that and keeps at most `MAX_DEVICES` (10) devices per user, oldest report evicted first. etag (VARCHAR(200) NULL), size (BIGINT NULL), sha256 (VARCHAR(64) NULL, stored lower-case): what the device says it holds of the episode's copy, from the report's new `episodes` shape (owner 2026-10-30, revision `a7c2e4f9d1b3`); null for the old `episode_ids` shape. Recorded for the operator; no rule reads them yet |
| `device_reports` | id (BIGINT identity PK), user_id (FK users CASCADE, indexed), device_id (VARCHAR(36), canonical v4), received_at (TIMESTAMPTZ NOT NULL DEFAULT now()), events (JSONB NOT NULL: the device's event log as sent — `[{at, kind, episode_id?, detail?}]`, data, never instructions). Index `ix_device_reports_device_id_received_at`. Owner 2026-10-30, revision `a7c2e4f9d1b3`. Written only by `services/devices/reports.store_report` (`POST /api/devices/{id}/report`), which prunes on insert to the newest `MAX_REPORTS_PER_DEVICE` (20) per device and `MAX_REPORT_DEVICES` (10) devices per user; read by `arc.cli device-report` |
| `trips` | id, user_id (FK CASCADE), anime_id (FK CASCADE), first_number, last_number, count (how many aired episodes it took, ≤ what was asked), state (`active` \| `finished` \| `cancelled` \| `expired`, varchar enum, default `active`), created_at, deadline_at (`created_at + trip_copy_days`), ended_at, device_id (String(36), nullable: the canonical v4 UUID of the device that started the trip and alone downloads, confirms and releases it — owner 2026-10-30, revision `3f7a1c9e5b42`; null for a trip made before it, claimed by the first device that confirms a copy or asks again). Partial unique index `ux_trips_one_active_per_show` on `(user_id, anime_id) WHERE state = 'active'` — any number of active trips per user, at most one per show (owner, 2026-10-28; revision `5d3e9a7c1b20`, which replaced M19's `ux_trips_one_active_per_user` on `user_id` — its downgrade refuses while a user has several active trips), held by the database as well as by `create_trip`. M19 T3 (FR-A12), revision `811a128415cc`, which also seeds `trip_max_episodes` (50) and `trip_copy_days` (14) |
| `trip_episodes` | trip_id + episode_id (PK, both FK CASCADE), state (`pending` \| `delivered` \| `expired` \| `cancelled`, default `pending`), available_at (copy first ready for this trip — the start of the `trip_copy_days` clock; stamped by the copy hook and by `create_trip` when a copy already exists), delivered_at (device confirmed; M19 T4 writes it — set and with released_at null, the episode is in that user's device-held set and the window skips it, without sliding past it; M20 T4, FR-A1/FR-A15, reversing 2026-10-06), released_at (device deleted its copy; T4 — the episode is back in the window from the next reconciliation). Index `ix_trip_episodes_episode_id`. "Available" is not a state: it is `pending` with a ready copy |
| `torrents` | id, **episode_id (nullable — null exactly when `kind = 'batch'`, enforced by `ck_torrents_kind_episode`; a batch belongs to no single episode, which is what makes every existing query keyed on this column ignore one by default)**, info_hash (unique), magnet, title, group, resolution, seeders, trusted, qbit_state, progress, **kind (`single` \| `batch`, NOT NULL DEFAULT `single`)**, **save_path (container-side, as the client was told — a single's is `downloads/<episode id>` and derivable, a batch's is `downloads/batch/<info hash>` and is not)**, **total_size**, **wanted_bytes (the sum of the *selected* files — the only size figure any rule, log or reservation may use, FR-A11)**, **manual (bool NOT NULL DEFAULT false, revision `f1a6d3c08b52`: a person chose this release by hand, FR-A13)**, added_at, completed_at, **evicted_at (TIMESTAMPTZ NULL, revision `244fbc2111f9` `torrents_evicted_at`, M20 T9: when retention removed this single's bytes; the row stays with `qbit_state = 'evicted'` as the **remembered release** a later want re-adds before any search, FR-T3/FR-A6, and kept on re-add, so a live row with it set is a re-fetch)**. `qbit_state` holds the client's state or one of Arc's decisions: `rejected`, `stalled`, `cancelled`, `unreadable`, `evicted` (`qbit.DECIDED_STATES`), or `missing`; **M21** adds `awaiting_pick` (`QBIT_AWAITING_PICK`, `acquisition/qbit.py`): a pack kept in the client stopped with nothing selected while a `pack_picks` row on it is pending, added to every set that lists decided or held states (each set that names `QBIT_UNREADABLE`). `seeders` is Nyaa's at pick time until `poll_qbit` replaces it with the tracker's scrape (FR-A16) |
| `torrent_files` | id, torrent_id (CASCADE), file_index (the index `torrents/files` reports and `torrents/filePrio` takes), path (as the torrent names it, relative to the save path), size, episode_id (nullable, SET NULL — the episode this file holds, per the filename parser at pick time), wanted (bool, NOT NULL DEFAULT false — whether Arc set its priority to 1), priority (what Arc last wrote, for the audit), progress (0..1, this file's own), completed_at. `UNIQUE (torrent_id, file_index)`; partial index on `episode_id` where not null; and a **partial unique index on `episode_id` where `wanted`** — an episode has at most one live claim anywhere, which is the invariant behind "one batch, several wants". Written only for a `kind = 'batch'` torrent: no rows at all continues to mean "the whole payload is one episode's", which is what every path written before FR-A11 assumes. |
| `pack_picks` | **M21** T1 revision `f6b2d0e4a859` (`pack_picks`; `models/acquisition.py::PackPick`, spec FR-A4, FR-D4): id, torrent_id (FK CASCADE), episode_id (FK CASCADE), reason (TEXT: the plan's `refused_reason`), candidates (JSONB `[{file_index, path, size, parsed_number \| null}]`, the pack's video files with the parser's reading), created_at, resolved_at (NULL while pending), resolution (VARCHAR(16) NULL: `picked` \| `dismissed`), picked_file_index (INT NULL), resolved_by (FK users SET NULL), **absent_since** (TIMESTAMPTZ NULL, M21 T10 revision `1e9bbaa45bb6`: the reconcile pass that first missed the pack in the client's listing; cleared when a listing shows it again; a second miss `GONE_AFTER` later dismisses the pick, §5.1). Unique `(torrent_id, episode_id)` while pending (`uq_pack_picks_pending`, partial on `resolved_at IS NULL`), plus `ix_pack_picks_episode_id` for the per-episode lookup; the resolutions are `PACK_PICK_PICKED` / `PACK_PICK_DISMISSED`. Written by the refusal path in `acquisition/jobs.py` and by the review routes (§5.2 step 4) |
| `jobs` | id, type, payload (JSONB), status, priority (lower runs first), attempts, max_attempts, run_after, locked_by, locked_at, last_error, created_at, started_at, finished_at; **M22** T4 (spec FR-D6): stop_requested_at (TIMESTAMPTZ NULL), stop_requested_by (FK users SET NULL), log_tail (TEXT NULL: the run's last 50 log lines, ≤ 4 KB, written when it finishes not `done` or having warned; §2 "Job control"); indexes `ix_jobs_type_last_run (type, finished_at DESC NULLS LAST, id DESC) WHERE status IN ('done','failed')` and `ix_jobs_stop_requested_by`. Partial expression index `ix_jobs_prepare_episode ON jobs ((payload->>'episode_id')) WHERE type IN ('transcode','remux')` behind `latest_transcode_jobs` / `latest_prepare_jobs` (M20; it replaced `ix_jobs_transcode_episode`, partial on `transcode` only, in revision `caf1811e8ee6`) |
| `job_type_pauses` | **M22** T4 (spec FR-D6; the same revision as the `jobs` columns): type (String(64) PK), paused_at (TIMESTAMPTZ NOT NULL), paused_by (FK users SET NULL). A row means no new job of that type is claimed (`claim_statement`'s `NOT IN` subquery); running jobs are unaffected |
| `rec_runs` | id, user_id, prompt, candidates (JSONB), picks (JSONB), model, created_at |
| `settings` | key (PK), value (JSONB) — admin-editable rules (preferred_groups, resolution, look_ahead_n, grace_days_g, unwatched_days_d, sub_lang, audio_lang, acquisition_paused, min_free_gb — FR-T6's storage floor in whole GB, default 10, 0..1000, 0 turning the guard off — slot_cap_k — FR-A10's per-user cap on shows fetching at once, default 5, 0..50, 0 meaning *unlimited*, which is the opposite of what 0 means for look_ahead_n, and batch_fallback — FR-A11's kill switch for FR-A4's batch exception, bool, default **true**, read in exactly one branch of `search_release` so that off leaves every other acquisition path byte-identical — it gates the attach as well as the pick, so no further file is enabled in a pack Arc already has, while a pack already downloading finishes the episodes it holds claims for, and offline_idle_days — FR-T7's idle rule for a ready episode's small offline copy, default 7, 1..365, read with a floor of 1, and trip_max_episodes — FR-A12's cap on one trip, default 50, 1..50 — and trip_copy_days — how long a trip's copy waits for the device, default 14, 1..365 — and trip_pack_min_seeders — the fewest listed Nyaa seeders a pack needs before a trip prefers it, default 10, 1..500, seeded by revision `e4b7c2a91f05` (owner incident 2026-10-06); all three read by `services/trips/rules.py`, clamped; and, from M20, watched_grace_hours — the delete-after-watching grace in hours after the last completion, default 6, 0..168 (0 = at the next hourly sweep), read by `retention/rules.watched_grace_hours` (behaviour in M20 T8) — and min_seeders_warn — fewer seeders than this on a fetch warns on the show, default 3, 0..100 (0 = never), read by `acquisition/rules.min_seeders_warn` (behaviour in M20 T9); both seeded by revision `a7d2e5c9f318` (`seed_m20_settings`), which also moves look_ahead_n from 2 to 1 where it is still exactly 2 — look_ahead_n's default is 1 since M20; and, owner 2026-10-20, slow_swarm_seeders — fewer seeders than this on a show's newest fetched release (null figures skipped) makes it *thinly seeded*, default 20, 0..500, 0 = never — and look_ahead_slow — the N a thinly seeded show gets instead of look_ahead_n, default 3, 0..10, never lowering N — both read with N and K in one query by `acquisition/rules.window_rules` and applied in `compute_wants`; and batch_prefer_ratio — on a finished show a pack with at least this many times the chosen single's seeders (and ≥ 4) is taken instead, default 3, 0..20, 0 = never, read by `acquisition/rules.batch_prefer_ratio` in `search_release`; all three seeded by revision `c4b8e1f2a9d6`; and, **M21** (owner 2026-11-03), demand_max_open — FR-A14's cap on a user's open demands, default 3, 0..20, 0 = no cap (like slot_cap_k), validated by `_bounded_int`, read by `acquisition/rules.demand_max_open`, seeded by revision `e5a1c9d3f748` (`seed_demand_max_open`; `INSERT … ON CONFLICT DO NOTHING`, the pattern of `a7d2e5c9f318`) — and batch_sweep_dry_run — bool, default true, while true the leftover sweep (§5.7) only logs, validated as a bool, read by `retention/rules.batch_sweep_dry_run` (a missing or non-bool row reads as true), seeded by revision `a8c3e1f5b960` (`seed_batch_sweep_dry_run`); and, **M22** (owner 2026-12-25), keep_max_open — FR-A17's cap on a user's open keeps, default 5, 0..20, 0 = no cap, validated by `_bounded_int`, read by `acquisition/rules.keep_max_open`, seeded in the `wants.kept_at` revision `658851e3b349` (T6)), plus per-show overrides under `override:anime:<id>` (`{preferred_groups?, resolution?}` — FR-A3, written by the M16 editor through `settings.write_override`/`delete_override`, which hold them to the same two validators the global keys use; a row naming neither field is deleted rather than stored). Written only through `arc/services/settings.py`, which validates every value (`validate` is a pure function, so the matrix is testable without HTTP) and logs one line per changed key with its previous value. The rule *readers* stay lenient by design — a hand-edited row is ignored with a warning rather than raising, because one bad row must not stop acquisition or shorten a grace period. |
| `offline_anime` | id (surrogate BIGINT PK), anilist_id / mal_id (indexed, **not** unique — it is somebody else's file), kitsu_id, anidb_id, title, synonyms (JSONB), type, episodes, status, season, season_year, picture, thumbnail, studios (JSONB), tags (JSONB), score (`score.arithmeticMean`, 0–10), duration_seconds (normalised from `duration.{value,unit}`), related (JSONB, the `relatedAnime` source URLs as given), search_text (title + synonyms, lowercased, joined by `" \| "`, with a **pg_trgm GIN index** so `ILIKE '%q%'` over 41k rows is an index scan). Composite index on (season_year, season). Replaced whole by the weekly import (§5.0a) |
| `offline_ids` | id (surrogate PK), anidb_id, anilist_id (indexed), mal_id (indexed), kitsu_id, tmdb_tv_id, tmdb_movie_id, tmdb_season, tvdb_id, tvdb_season, imdb_id (the first when the entry carries several), type. Fribb's `anime-lists`, and the only route from an Arc show to a **TMDB** id — AniList publishes none. An entry with neither an AniList nor a MAL id is dropped on import: nothing could ever reach it |
| `offline_imports` | source (PK: `manami` \| `fribb`), version (manami's release tag out of the header's `$schema`; Fribb's `ETag`/`Last-Modified`/download date), imported_at, rows, checksum (sha256 of the downloaded file — an unchanged file skips the parse and the replace entirely) |

M16's failure banner (FR-W6, §5.4b) adds **no table and no column**: it is a
read of `wants` + `episodes` and one of `mal_write_log`, and the one thing it
stores — which rows a reader has dismissed — lives in that browser's
`localStorage` and never reaches the server.

## 5. Key flows

### 5.1 Acquisition
1. Scheduler job `compute_wants` (every 15 min and on any list/progress
   change, and when a progress report crosses 50 %): for each `list_entries`
   row in watching/planned, take the user's furthest completed episode number
   `p`; want episodes `p+1 … p+N` that have aired (or air today) — N defaults
   to 1 since M20 — and `p+N+1` too while the user's `watch_progress` on the
   first of them is in `[0.5, 0.9)` (the halfway prefetch, `_halfway`), minus
   the episodes a device of the user holds (`_device_held`: delivered,
   unreleased trip copies ∪ `device_holdings` reported in the last 14 days),
   **without** sliding past them. Since M21 the same window also runs from
   the user's walk on any show (`walks.after_number`) and, for a show in an
   open rewatch pass, from the pass position instead of the list's (§5.1a
   "M21"). Add the user's open demands (FR-A14) unconditionally. Upsert into
   `wants`. Remove wants
   for shows now dropped/completed (not demands, and not walks that moved
   after the status change, §5.1a M21). Apply rule FR-T2 (drop stale wants).
2. For each episode with ≥1 active want and state `not_wanted`/`unavailable`
   (retry due) → state `wanted`, enqueue `search_release`.
3. `search_release`: build Nyaa RSS queries (romaji + english title, episode
   `- 07` / `E07` variants, resolution), fetch, parse each title with the
   parser, keep candidates whose title matches the anime (fuzzy ≥ threshold)
   and episode number equals; rank by rules; pick top; write `torrents`; add
   to qBittorrent with category `arc` and save path `/data/downloads/<episode
   id>/`; state `downloading`. No candidate → schedule retry per FR-A6.
   Since M20 a remembered (evicted) single is re-added before any query
   (FR-A6, M20 T9), and every streaming single is added sequentially, first
   and last pieces first (§5.3d).
4. `poll_qbit` (every 60 s): sync progress; on completion → state
   `downloaded`, ingest the largest video file (`library.ingest_file`, called
   inline) and enqueue `match_file` for the row it wrote.
   For a pack (§5.1a) a file is complete only when the client says so **and**
   it is on disk with bytes allocated (`_absent_on_disk`: missing, empty, or a
   sparse pre-allocated shell — under 1 % allocated above 8 MiB, under
   `min(64 KiB, size)` below; M20.4, owner incident 2026-10-29): otherwise its
   progress is reset, `torrents/recheck` is asked for (`QbitClient.recheck`)
   and `qbit_reselect` is queued so KEEP starts the pack. A row Arc already
   **stamped** is re-examined while the pack is in `error`/`missingFiles` or
   while its episode still sits `downloaded`, and the hand-off itself refuses
   an absent file; a file that never finished is never a phantom, so a pack
   that errors mid-download stalls on the first poll as before, and one whose
   completed files are all there still stalls. While the client is in
   `CHECKING_STATES` (checking, `moving`, `allocating`), or within
   `RECHECK_COOLDOWN` (10 min) of Arc's last recheck, the pack waits — no
   stamp, no second recheck, no stall — for at most `RECHECK_ATTEMPTS` (2)
   rechecks while the files stay absent (process-local count, reset once they
   are fine); after that one error line ("giving up") and the stall rule
   decides. A pack in `SETTLED_STATES` with a wanted file of an episode still
   pending that is not a recheck's absent file, not checking, not waiting on
   or given up on a recheck, with no re-selection queued, and with
   acquisition neither paused nor under the storage hold, is started by the
   poll itself (`BatchPoll.start`, after the flush and the stops; one log
   line per entry into the stopped state, process-local `_STARTED`; after
   `START_ATTEMPTS` (10) ignored starts one error line and no more starts for
   a day): a start that lands while the client checks leaves the pack
   stopped, and a wanted row is always KEEP (production torrent 112,
   2026-10-29). A hand stop in the WebUI is not respected — Arc is the only
   operator of packs. A pack running with nothing wanted is stopped.
   `search_release` reads the episode's state unlocked and stops if
   it is past searching, then takes the trip's `('trip_pack', anime)` advisory
   lock **before** it locks its own episode row (`FOR NO KEY UPDATE`, as
   `_lock_targets` and the manual choice's `_lock` now are): the old order —
   row lock `FOR UPDATE`, then queue on the advisory lock — met the holder's
   `torrent_files` insert, whose foreign key takes `FOR KEY SHARE` on every
   sibling episode, and Postgres broke the cycle with `DeadlockDetectedError`.

Trips (FR-A12, M19 T3) enter this flow at step 1 and nowhere else: the
reconciler adds every `pending` row of an `active` trip to `desired` (like a
sample), marks the rows nothing else asked for `wants.trip`, starts their
searches at priority 160 (behind the window's 150). Once a trip copy is
delivered and not released, the user's window skips that episode (M20 T4,
FR-A1's device skip, reversing the owner's 2026-10-06 "not left out"); the
device releasing it brings it back. The rest —
search, download, match — is unchanged; a torrent taken only for trip-only
episodes is sent to the bottom of qBittorrent's queue (`torrents/bottomPrio`).
§5.4e has the whole of it.

### 5.1a Acquisition as built (M6)
- **M22 kept episodes (owner 2026-12-25; built in M22 T6; spec FR-A17,
  FR-A10, FR-T2).** New `services/acquisition/keep.py`, mirroring
  `demand.py`. `keep(session, user_id, episode, now, settings)` runs under
  `lock_wants`: (1) a `ready` episode gets no row — the client goes
  straight to the copy (the episode is re-read after the lock, so one that
  became ready meanwhile is answered `ready` too); (2) not aired →
  `not_aired`; (3) an open keep is answered as it stands — `kept_at`
  restamped only when at least `RESTAMP_EVERY` (1 h) old, and no search,
  `qbit_top` or reconciliation queued, nor a cap/pause/hold refusal; (4) the cap → `keep_cap` with `open[]`; (5) when the episode
  still needs fetching, `acquisition_paused` or `storage_held`; (6) upsert
  `kept_at = now`, clearing the drop fields and `trip`/`sample`; (7)
  `start_search(retry_now, DEMAND_PRIORITY)`, `qbit_top` when it is
  downloading, and `enqueue_compute_wants`. No live remux (nobody is
  watching). Also `open_keeps(user)` and `withdraw_keep()`. In `wants.py`,
  `_kept_wants(session, now, stale)` beside `_demanded_wants`: **open**
  keeps enter `desired` unconditionally, like demands — no K slot, and no
  device skip before the device has the episode; **satisfied** (a
  `device_holdings` row for (user, episode) with `reported_at >= kept_at`)
  → `kept_at` cleared and the row shelved with `drop_reason =
  'kept_on_device'` unless something else wants it, so retention's anchor
  is the G-day grace of a dropped want; **finished** (`finished_at >=
  kept_at`) → deleted, as a finished demand; **stale** (`kept_at < now −
  D`) → `_drop_stale`, the download cancelled. A kept trip episode is no
  longer trip-only and gets a rendition, as a demanded one does. A demand
  and a keep on one episode coexist on one row, each cap counting its own.
  *As built (T6):* `_kept_wants` returns `open` (stale ones included),
  `finished`, `satisfied` and `stale`; finished wins over satisfied. A
  demand and a keep on one row are "something else" for each other only
  while open and not stale, so a stale demand never ends an open keep and
  the other way round (`compute_wants`). A dropped `kept_on_device` row is
  then left exactly as found by every later run — never relabelled
  `REASON_NOT_WANTING`, never deleted for leaving a followed show's window
  — so retention's G-day anchor survives until the sweep removes the files
  and the tombstone with them; a source that wants the episode again
  revives it as an ordinary want. `_live_wants` never counts a kept row as
  a slot occupant; `_start_searches` restarts a kept episode's search at
  the demand's priority; `_drop_stale`'s window rule skips rows with
  `kept_at`, and a stale keep is dropped (`ready`, `kept_at` cleared) or
  deleted (otherwise) exactly as a stale demand. The keep's upsert clears a
  revived row's leftover `demanded_at` (only a new click makes a demand),
  and `demand.withdraw` counts an open keep on the row as "still followed",
  as `withdraw_keep` counts a live demand. *Review round (2026-12-25):*
  **one definition of an open keep** — `wants.open_keep_clause(cutoff)`
  (live, `kept_at >= now − D`, not `keep_finished_clause`, not
  `keep_held_clause`, over `Want` outer-joined by `keep_progress_join`) —
  read by `open_keeps` (the cap and its list), `keep_is_open` (`GET …/keep`,
  `demand.withdraw`) and, as selected columns, `_kept_wants`; so a stale or
  satisfied keep the reconciler has not yet ended counts toward no cap and
  a press on it is a new keep. The keep's routes are its own
  (`api/keeps.py`, §8): `POST /api/episodes/{id}/offline` is **not** a keep
  and still 404s on a not-ready episode, because the installed client
  re-sends it with no press (its 20 s poll for records awaiting the server
  and its re-ask when a small copy 404s, trip records included) — made a
  keep, that would create keeps nobody pressed, restamp them every 20 s (the
  D-day ending never firing) and re-raise the search every 20 s. `keep_gate`/`KeepGate` (in
  `keep.py`) are the read side, as `demand_gate` is the demand's, and feed
  `AnimeDetail.keep` `{open[], max, refusal}` and `EpisodeOut.kept`.
  The kept episode is prepared for streaming as normal (§5.3c; the remux
  takes seconds) and then gets its small copy (§5.3b) — never the
  trip-only copy-only path (`trips/rules.py::trip_only_episode_ids`,
  `needs_rendition`, `trips/hooks.py`), which is tied to trip rows; the
  cost is one extra encode when only the burn-in transcode applies.
- **M21 window and demand rules (owner 2026-11-03; built in M21 T3; spec
  FR-A1, FR-A10, FR-A14, FR-W7).** In `services/acquisition/wants.py` and
  `demand.py`; they replace M20's "demand only inside the window" (the
  bullet below keeps M20's window, skip and prefetch, which still hold).
  - *Admitting a demand* (`demand()`, under `lock_wants`): (1) a `ready`
    episode writes nothing and counts for nothing; (2) not aired
    (`is_aired`/`aired_through`) → refuse `not_aired` ("This episode hasn't
    aired yet."); (3) the caller already has an open demand on it → restamp
    `demanded_at`, skip the cap; (4) `open_demands(user) >= demand_max_open`
    (cap ≠ 0) → refuse `demand_cap` with `open: [{episode_id, anime_id,
    title, number}]` and "You already have 3 episodes on request. Finish or
    cancel one first." — an open demand is a live want
    (`dropped_at IS NULL`, `demanded_at IS NOT NULL`) with no
    `finished_at >= demanded_at`, counted under the lock so two clicks
    cannot both take the last place; (5) paused / storage-held and the
    episode needs fetching → refuse as before; (6) upsert,
    `start_search(retry_now, DEMAND_PRIORITY)`, raise a queued search,
    `qbit_top`, `_start_live` — unchanged. `withdraw()` (`DELETE
    /api/episodes/{id}/demand`) first asks — while the row is still a
    demand, which never occupies a slot, so it cannot admit its own show —
    the caller's own plan (`wants.user_plan`, one user's lists, as
    `slot_view`) plus an active trip of theirs pending on the episode
    whether anything they follow still wants it, then sets `demanded_at =
    NULL`. If so the row stays live as an ordinary want
    and nothing is cancelled (a download the admitted window wants runs
    on). If not — an unfollowed show, outside every window, a show the slot
    cap holds — it **shelves** the row at once (`REASON_WITHDRAWN`,
    "withdrawn on request"; the reconciler relabels it `REASON_NOT_WANTING`
    on a show nobody follows, leaves it on a held one, and on a followed,
    admitted show deletes it by the ordinary left-the-window rule) and releases the
    episode or cancels its download through `release_if_unwanted` /
    `cancel_if_unwanted` (which keep it while another user or a trip still
    wants it) — even while acquisition is paused, since the user asked and
    it frees space. `compute_wants` is queued either way. On a held show the
    row stays shelved until the show gets a slot and its window revives it
    (the M20 rule), so a withdrawn demand never occupies a slot.
  - *Demand lifetime* (`_demanded_wants(session, now, stale)`): every open
    demand is in `desired` **unconditionally** — any list status, progress,
    dormancy, slot cap, device holding, N = 0. It ends when finished
    (`finished_at >= demanded_at` → `_reconcile` **deletes** the row rather
    than shelving it: a drop anchor would keep the file G days, the fresh
    `finished_at` gives the 6-hour watched grace), when stale
    (`greatest(demanded_at, watch_progress.updated_at) < now − D` in any
    episode state → `_drop_stale` with `STALE_DROP_REASON`; only a new click
    revives it — or, when the episode is not `ready`, the row is
    **deleted**: there is nothing for retention to anchor, and a dropped row
    would keep a later window from fetching the episode), or when
    withdrawn. A finished or stale demand that a
    window, walk, pass, sample or trip still asks for — a held show's
    pre-cap window included (`_Plan.held_windows`) — is not deleted or
    dropped: `_reconcile` clears its `demanded_at` and it lives on as an
    ordinary want under that source's own rules (FR-T2's own `quiet_since`,
    the trip's lifetime) — it stops counting toward `demand_max_open` and
    loses `DEMAND_PRIORITY`; only a stale demand nothing else wants is
    dropped and its download cancelled. A dropped demand revived by a
    window or trip also loses `demanded_at`: only a click makes a demand
    again. A demand's row is never trip-only and never a sample — the
    upsert clears `trip` and `sample`, so a trip's cancel and release and a
    sample's cancel (which skip such rows as their own) count it as the live
    want it is. A demanded trip episode always enters `desired` (so it gets
    an HLS rendition). `plan.covers` and M20's coverage helpers went with
    their last callers in T4 (`fetchable` now reads the demand gate, §5.4a);
    the window-only refusal is deleted.
  - *Windows per (user, show)* in `_plan_wants`. Base position `p_base`: an
    open rewatch → `p_rw` (the highest number with `finished_at >=
    started_at`, else 0) and the list window is **suspended**; else a
    watching/planned non-dormant entry → `watched_through(list progress,
    highest completed)`; else none. Walk position `p_walk`:
    `walks.after_number` when `touched_at >= now − D` and, with a rewatch
    open, `touched_at >= started_at` (`walk_counts`; nothing about the list
    entry is read). A walk otherwise ends by being **deleted** where the
    ending happens (`acquisition/walks.end_walk`): the user setting the show
    dropped, on hold or completed in Arc (`set_list_entry`, only when the
    request changes the status — a score edit or a re-sent status ends
    nothing, a MyAnimeList-side change ends nothing), FR-W5's auto-complete,
    and a rewatch pass ending by the switch or on its last episode when the
    walk moved during the pass (the pass's fetching stops with it). Reading
    the entry instead fails: FR-S4's own list advance stamps it in the very
    instant a finishing report moves the walk. The window is `window(p_base) ∪
    window(p_walk)`, each with `show_look_ahead`, its own `_halfway`
    prefetch on its own first episode and the `_device_held` skip;
    `plan.progress[pair]` is the lower of the positions present.
  - *Slots* (FR-A10): a walk-only or rewatch show is a `SlotShow` like a
    listed one (`updated_at` = the later of the walk's touch and the pass's
    start). The prefetch stays outside the cap; demands stay outside K.
  - *Delete or shelve*: `following = wanting ∪ walking ∪ rewatching`
    replaces `wanting` in `_reconcile`'s choice between deleting a
    watched-past row and shelving it. A lapsed walk's leftovers are shelved
    `REASON_NOT_WANTING`. FR-T2's `quiet_since` also takes
    `walks.touched_at` and the open pass's `started_at`; a rewatch never
    expires, its ready episodes go stale like any other. In-flight
    protection is unchanged. N = 0 empties the windows; demands are still
    honoured; pause remains the hard stop.
  - *Never cancelling a demanded download*: `cancel_if_unwanted` /
    `release_if_unwanted` cancel only when `_still_wanted` finds no live
    want, and an open demand is always live — so the held-show
    `_watched_past` branch, the not-wanting shelve, the sample cancel route,
    trip cancel/release (`trips/cancel.py`, `release.py`) and `reject.py`
    never stop it (no rule change; a docstring line and defensive tests).
  - *Samples* (FR-A8, retired): the show page stops offering "Try episode
    1", `POST /api/anime/{id}/sample` answers 410, and `_sample_wants` and
    `wants.sample` stay until the live rows have ended.
- **M20 window rules (T4, owner 2026-10-13).** All in
  `services/acquisition/wants.py`, all computed per reconciliation and stored
  nowhere except the demand stamp. `window(…, held, prefetch)` stays pure:
  candidates `p+1 … p+N(+1)` that have aired, minus `held` (episode ids), and
  the reach is **not** extended past a held one — a binge from the iPad must
  not make the server fetch beyond the device's last episode. `_plan_wants`
  reads `_device_held(session, users)` (`trips.rules.delivered_to` ∪
  `device_holdings` with `reported_at` within `DEVICE_HOLDING_DAYS` = 14) and
  `_halfway(session, pairs)` (the `watch_progress` row on each (user, show)'s
  first candidate, `0.5 ≤ position/duration < 0.9`). (Until M21 it also kept
  the window before the skip as the set a demand was allowed in; M21 lets a
  demand reach any aired episode, above.)
  The halfway prefetch's episode (`p+N+1`) is outside the slot cap: it is not
  counted when deciding whether the show is hungry or an occupant (so
  `_live_wants` returns occupants per episode), and a show held by the cap
  still contributes it to `desired`. `compute_wants` takes `lock_wants`
  (`pg_advisory_xact_lock(WANTS_LOCK_KEY)`, shared with `demand()`), records
  `planned_at`, and adds `_demanded_wants` — since M21 every open demand,
  unconditionally (above) — to `desired` after the plan, so a demanded
  episode beats both the skip and the slot cap. `_reconcile`
  never deletes or shelves a live row whose `demanded_at` is later than
  `planned_at` (the second guard behind the lock). `_live_wants` counts a
  demanded row as live (not hungry) but never as an occupant, like a sample.
  `_start_searches` starts a demanded episode's
  search at `DEMAND_PRIORITY` (100). The trigger for the prefetch is
  `playback.progress.record_progress`: its upsert also returns
  `old.position_s`/`old.duration_s`, and an upward crossing of
  `PREFETCH_FRACTION` (0.5) queues `compute_wants` (deduplicated on the type);
  the offline replay (`playback/sync.py`) goes through the same function.
  `services/acquisition/demand.py` is the press on play: a `ready` episode
  returns at once (nothing written); otherwise take `lock_wants`, refuse an
  un-aired episode and a new demand beyond `demand_max_open` (M21, above),
  refuse while paused / storage-held
  when the episode still needs fetching (`not_wanted`/`unavailable`/`wanted`/
  `searching`), upsert the want (`INSERT … ON CONFLICT DO UPDATE` with
  `demanded_at = now` and the drop cleared, so two presses cannot collide),
  `start_search(priority=100, retry_now=True)` and raise a pending search's
  priority to 100, `qbit_top` when downloading, `compute_wants` queued.
  `services/acquisition/holdings.py` takes an advisory lock on
  (`HOLDINGS_LOCK_KEY`, `hashtext(user:device)`), replaces one device's rows
  (unknown episode ids dropped), deletes the user's rows older than 14 days,
  keeps at most `MAX_DEVICES` (10) devices per user (oldest report evicted),
  and queues `compute_wants` when anything changed.
- **Dormant imports (FR-A9, 2026-09-13).** Before the window there is a
  question of whether the entry counts at all. A `watching`/`planned` entry
  with `list_entries.activated_at IS NULL` whose show is not `RELEASING` is
  **dormant**: `compute_wants` skips it entirely — it contributes nothing to
  `desired` and its (user, show) does **not** join `wanting` — so any want it
  left behind is shelved (`dormancy.REASON_DORMANT`, "imported; not touched in
  Arc yet") rather than deleted, retention keeps its grace anchor, and a
  download in flight for it is cancelled by the ordinary
  `cancel_if_unwanted` + `qbit_cancel` path. The reason is distinct from
  `REASON_NOT_WANTING` only in what it *says* — an admin reading the wants
  table after an import needs "never picked up" told apart from "put on hold" —
  and both revive unconditionally, so touching the show brings the row straight
  back. The rule itself is `arc/services/acquisition/dormancy.py`, a leaf with
  no service imports: `catalog.lists` writes the stamp and cannot import
  `acquisition.wants` without closing a cycle through `catalog.airing`, so
  `activate()` and `is_dormant()` live where both sides can reach them.
  `is_dormant` takes *whether the show is airing* rather than the show, because
  that is the catalogue's question and the answer is a boolean by the time this
  rule cares. The writers of the stamp and no others: `set_list_entry` (every
  successful PUT, including one that re-sends the status the show already has —
  which is what the Show page's "Fetch this show" button does), **every**
  progress report for a show that has an entry
  (`playback.progress._activate_entry`, so Play is a touch from thirty seconds
  in rather than from 90 %; it never *creates* an entry, because "pressed play"
  is not "is watching this show" — FR-S4 draws that line at the completion, and
  the entry it creates there is activated) and `arc.api.mal.revert` (FR-M7's
  third user-originated event, including the entry a reverted removal
  recreates). Every MyAnimeList-driven path — import, push, conflict resolution
  — leaves it exactly as it found it. **`request_sample` deliberately does
  not**: "Try episode 1" writes one want for one episode, which is what was
  asked for, and activating would hand the show the whole N-episode window. For
  the same reason its `AlreadyFollowing` refusal now asks about the *window*
  rather than the status — a **dormant** watching/planned entry has no window,
  so a sample is allowed on one and behaves exactly like a sample on an
  unlisted show (the reconciler does not put the pair in `wanting` either).
- **Slot cap (FR-A10, 2026-09-13).** After the window and before `desired`,
  per user: at most K shows may be fetching at once (`slot_cap_k`, default 5,
  0 = no cap). `arc/services/acquisition/slots.py` is a leaf holding the pure
  `assign_slots(shows, k) -> (admitted, waiting)` over `SlotShow(anime_id,
  airing, updated_at, fetching, hungry)`; the two flags come from the
  reconciler, which is the only place that knows the wants and the window.
  **fetching** (an occupant) is a live, non-`sample` want of that user on an
  episode whose state is not one of `slots.SETTLED` — `ready` (arrived, waiting
  to be *watched*, so a user who let three episodes pile up does not stop
  fetching everything else), `unavailable` (FR-A6 gave up and retries daily;
  five unfindable shows would otherwise freeze a list for ever, and the retry
  needs no slot because it is not competing for the disk or the download queue)
  and `failed` (an admin's problem, not a slot's). **hungry** is a window
  episode with no live want of theirs: a show with nothing to ask for competes
  for nothing, which is what makes "one of the five finished, so the sixth
  starts" true on the next tick rather than handing the slot back to the show
  that has finished. Occupants are admitted whatever K says (lowering K cancels
  nothing and only stops new starts), free slots go to `RELEASING` first and
  then by `list_entries.updated_at` descending, ties keeping the reconciler's
  (user, anime) order. A show held back contributes **nothing**, and the pairs
  go to `_reconcile` as a set of rows it must not touch — not shelve, restamp,
  revive or delete, with one exception: a **live, non-sample** want whose
  episode is at or below the user's progress takes the ordinary "left the
  window" delete, because the user has watched past it and the completion in
  `watch_progress` is the anchor retention measures FR-T1's grace from, so the
  row has nothing left to say. Without that, a want the user had finished would
  sit live until the show next won a slot — and a live want makes the sweep skip
  an episode, so the cap would end up pinning files to the disk. Dropped rows,
  rows still inside the window and samples are untouched. The first shape of this was "its window intersected
  with the wants it already has", which a review broke: a want FR-T2 dropped on
  a `ready` episode belongs to a show that is hungry but not an occupant, so
  contributing only the *live* rows left that key out of `desired` while the
  show was still in `wanting`, and `_reconcile` deletes such a row — losing the
  `dropped_at` retention measures FR-T1's grace from, and handing the row back
  live the moment a slot freed, bypassing FR-T2's Arc-side-touch revival. A show
  in **neither** of `assign_slots`'s lists (settled: not fetching, not hungry)
  is not held back and still contributes its window, which for it is exactly the
  rows it already has. `WantsResult.waiting` counts the (user, show) pairs held
  back;
  `wants.slot_view(session, user_id)` is the same computation narrowed to one
  user, which is what `ListEntryOut.waiting` and the show page's note read, so
  "this show is waiting" on the page and "this show creates no wants" in the
  next reconciliation are one predicate. It carries `paused` and `held` with it,
  because "Arc starts this one when one of them finishes" is a promise and a
  stopped or held reconciler cannot keep it — `ListEntryOut.waiting_reason`
  (`slot` | `paused` | `held`) is what the page switches its sentence on.
  Nothing is persisted and nothing cached — a slot frees itself when an episode
  becomes ready, which no request is there to see. For one user the episode read
  is narrowed to `number > progress` per show, which is exact rather than
  approximate: `aired_through` is a max over dated past episodes, so dropping
  the ones at or below `progress` can only lower the boundary to `<= progress`,
  and `is_aired`'s `number <= boundary` is false for every episode the window
  considers either way. N, K and the thin-swarm pair come from one
  `rules.window_rules` read.
  Dormancy comes first: an untouched import is not a show
  waiting for room. Seeded by migration `7c1d5b3ae4f2`.
- **Storage guard (FR-T6, 2026-09-13).** `rules.is_storage_held` measures
  `shutil.disk_usage(DATA_DIR)` through `arc/services/storage.py` (a leaf that
  walks up to the nearest existing parent, and answers `None` rather than zeros
  when nothing in the chain can be read) and compares the free bytes against
  `min_free_gb` with the pure `rules.storage_hold`. While held: `compute_wants`
  **still reconciles** — dropping, shelving, releasing and cancelling all free
  space — and only `_start_searches`'s starting half is skipped (an episode with
  a live want is skipped, not released: it is still wanted); `search_release`
  requeues itself on `PAUSED_RETRY` through the same `_requeue_paused` the pause
  uses, with `HELD_LOG` naming the disk instead of the switch; `poll_qbit` and
  the transcodes are untouched, because finishing what has landed is how a
  source becomes deletable. A floor of 0 never holds, exactly *at* the floor is
  not held, and a measurement that fails never holds (logged once, then
  quietly). `compute_wants` takes `settings` for this and nothing else; without
  one there is no measurement and therefore no hold, which is the same answer a
  failed measurement gives. Nobody presses a hold and nobody clears it: the
  next tick after retention frees room starts fetching again.
- `compute_wants` (every 15 min, after any list change, and after a watch
  completion): for each **non-dormant** `watching`/`planned` entry, `p` = max(furthest
  completed episode, list progress); wants `p+1 … p+N` (`look_ahead_n`,
  capped at 10) that have aired. **N is per show** (owner 2026-10-20):
  `show_look_ahead` makes it `max(N, look_ahead_slow)` for a *thinly seeded*
  show and leaves N = 0 at 0. `_thin_shows` answers that in **one** statement
  for every show in the plan — a `UNION ALL` of singles
  (`torrents.episode_id → episodes.anime_id`) and batches
  (`torrent_files → episodes.anime_id`), rows with null `seeders` left out
  (`_refetch` clears the figure and restamps `added_at`), then `DISTINCT ON
  (anime_id)` by `added_at desc, id desc`; thin when that newest row's
  `seeders < slow_swarm_seeders`. No query at all when the threshold is 0, N
  is 0 or `look_ahead_slow <= N`. Derived on every plan, stored nowhere; the
  per-show N feeds the `window()` call and the slot-cap `extra` test, so
  the halfway prefetch is `p+N_show+1` and stays outside the cap; since M21
  it is the N of walk and rewatch windows too. One INFO
  line per `compute_wants` names the thin shows (ids when ten or fewer).
  **In-flight rows are not cancelled by a shrinking window**: in `_reconcile`,
  a live want of a followed show whose episode is `downloading` (`IN_FLIGHT`;
  `searching` is not protected — releasing it loses no bytes) and above the
  user's progress is kept even when the window no longer reaches it, and is
  deleted on the first run after the episode stops downloading
  (`downloaded`/`matching`), after which its files are retention's as for any
  ready episode outside the window. Not when N = 0 (`keep_in_flight` is
  `plan.look_ahead > 0`): that is the hard stop and cancels as before.
  Watched-past rows are still deleted and a show leaving `wanting` still
  shelves and cancels. A want whose show leaves watching/planned
  (on_hold/dropped/completed/off-list) is dropped with reason "show no
  longer watching or planned" (not deleted) so retention keeps a grace
  anchor; only a want the user watched past is deleted. Episodes with a live want in `not_wanted` (or
  `unavailable` after a 1-day retry delay) → `wanted` + `search_release`.
  A `wanted`/`unavailable` episode with no live want returns to
  `not_wanted`; `searching` onwards is never touched by the reconciler.
- `search_release`: `wanted→searching`; Nyaa search + filter + rank; top
  pick → `torrents` row (reuse on duplicate hash) → qBittorrent add →
  `downloading`. One attempt is up to 10 query forms and, for a `FINISHED`
  show that found fewer than three candidates, up to 9–18 group-narrowed forms
  after them (§6) under a 20-request ceiling — some 40 s of paced requests,
  which nothing in the queue reads as stuck: there is no
  per-handler timeout, `WORKER_STALE_AFTER` (2 h) bounds *silence* rather than
  work, and the worker's 30 s heartbeat is its scheduler's own tick on the same
  event loop. No candidate → requeue itself (same dedupe key): every 30
  min while the episode aired < 24 h ago, else every 6 h; after 14 days →
  `unavailable` "no acceptable release found". qBittorrent unreachable →
  backoff, stays `searching`.
- `poll_qbit` (every 60 s): syncs progress/state for Arc-category torrents;
  on completion → `downloaded`, largest video file under the mapped host
  directory is ingested with `expected=[anime_id, number]` so the matcher's
  prior applies → `matching` → `matched` via `link()`. A torrent that
  vanished from the client → `unavailable` "removed from client". A **second
  loop** in the same handler does the same for a batch one file at a time, off
  the same `torrents/info` answer (FR-A11, the batch bullet below).
- `qbit_reselect` (per torrent, priority 60, FR-A11): the only writer of a
  batch's file selection and run state after the pick — `torrents/files`,
  `filePrio` 0 then 1 from the rows, then start / stop / delete-with-files per
  `batch.disposition()`. Queued by `claim_existing`, the reconciler's cancel,
  retention and a rejected member; a job for the two reasons `qbit_cancel` is
  one (the batch bullet below).
- `qbit_top_prio` (per episode, priority 60, FR-A12, M19 T5): `torrents/topPrio`
  for the single or pack a `downloading` episode is fetched from, once it is no
  longer trip-only (the trip-packs bullet below). Queued by the reconciler.
- `qbit_forget_pack` (per torrent, priority 60, M21 T7, FR-A4): deletes a
  dismissed pack pick's pack from the client **with its files**, and only for
  a row that is the `unreadable` tombstone by then (§5.2 step 4). Queued by the
  dismiss route and by the pick reconciliation below.
- **Pack picks and the batch poll (M21 T7).** A pack held for a person's file
  pick is `awaiting_pick`, in `DECIDED_STATES`, so the batch poll skips it
  exactly as it skips the other held and decided states (no `torrents/files`
  call, never re-stated `missing`, never started), `claim_existing` never
  attaches to it and `qbit_reselect` writes nothing to it. What notices it is
  **`compute_wants`** — the job that revives `unavailable` episodes — which
  first reads the pending picks' hashes and, if there are any, the client's
  `torrents/info` listing, **then** takes `lock_wants` (M21 T10: the listing
  is an HTTP read and the hashes a plain row read, so the global want lock is
  never held across qBittorrent's answer), and only then runs
  `pack_picks.reconcile`, which locks the pick rows — the routes' order, the
  want lock then a pick's row, so a pick and this pass cannot deadlock. It
  dismisses, with a reason: a **dead** pick —
  nobody wants the episode any more, or it is out of `unavailable`/`wanted`
  with a live claim or a live single of its own (the daily revival found a
  release); a pick whose pack is **gone** from the client — the **two-pass
  rule** (M21 T10, `pack_picks.gone_from`): judged only on a non-empty
  listing, the first pass that misses the pack stamps `pack_picks.absent_since`,
  a listing that shows it again clears the stamp, and only a miss at least
  `GONE_AFTER` (an hour) after the stamp dismisses it, since a restarted
  qBittorrent lists short at first; a client that cannot be reached, or lists
  nothing, is "unknown" and neither confirms nor clears a miss, and so is a
  pick opened after the listing was read (its hash was not among those asked
  about; the job commits its read of the hashes before the HTTP call, so the
  listing is not made inside an open transaction). A pack found gone takes
  **every** pending pick on it with it, in the same pass and for the same
  reason, and is forgotten once; and a **stale** pick pending **D** days (`unwatched_days_d`,
  floored at one day) — this age rule is skipped while acquisition is paused
  or held, when nobody can act on a pick. The pick half runs during a pause;
  the wants half does not. Dismissed is the same ending as the dismiss
  route's. Idempotent: a resolved pick is never looked at again. The
  slow-swarm rule's "newest release" (`wants._thin_shows`) skips a pack in
  `awaiting_pick`: Arc is not fetching it.
- **Stalls (FR-A6, 2026-09-13).** The same handler gives up on a torrent that
  is going nowhere, which before this it never did: `poll_qbit` reacted only to
  a torrent that had *vanished*, so a dead magnet held one of qBittorrent's
  download slots until a person noticed. `jobs.stall_reason` is a pure function
  of one `torrents/info` row, and it says *stalled* for a torrent in
  `metaDL`/`forcedMetaDL` past `STALL_METADATA_MINUTES` (60), or one in
  `downloading`/`forcedDL`/`stalledDL` past `STALL_NO_BYTES_HOURS` (6) that has
  either fetched nothing ("no bytes after 6 hours") or whose swarm the tracker
  says is empty ("no seeders after 6 hours"). Then: the row is marked
  `torrents.qbit_state = "stalled"` and the episode → `unavailable` with that
  sentence, **the session is flushed**, and only then `torrents/delete` **with
  files** — so a client that stops answering mid-poll leaves a coherent
  database and one torrent to tidy up, which the next poll does (a `stalled`
  row still present in the listing is deleted again, `qbit.DELETE_ON_SIGHT`).
  FR-A6's ordinary retry schedule takes the episode from there.
  Four exclusions, each of which was or would have been a bug:
  - **the clock is the client's own `time_active`**, never `torrents.added_at`.
    Now that Arc bounds the queue, a torrent sits in `queuedDL` for hours and
    then starts downloading already nine hours old with nothing fetched —
    against the row's age that is a stall on its first poll, and `stalledDL`
    (which means only "no bytes this instant") would have made it one. A client
    that does not report `time_active` stalls nothing.
  - **an empty swarm is only ever the tracker's two figures**
    (`num_complete`/`num_incomplete`, both scraped and both 0 —
    `TorrentInfo.dead_swarm`). `num_seeds`/`num_leechs` are the peers this
    client holds *right now*, are reported as 0 all the time on healthy
    torrents between announces, and reading them would delete a 60 %-complete
    download. `-1` on either tracker figure means "not scraped yet" and is
    mapped to `None`.
  - a state outside the allow-list (`queuedDL` is most of the queue for hours
    after a list import, `stoppedDL`/`pausedDL` is a person's own decision —
    production had 297 of those), and a *complete* torrent.
  - anything with `dlspeed > 0`: bytes are arriving, which settles it.

  A `stalled` row outlives the torrent, and `poll_qbit` **never moves an
  episode on account of a row that already carries a decision**. Rows are
  polled oldest first, so without that guard the stalled attempt — gone from
  the client by Arc's own hand — dragged an episode that had since been
  retried from `downloading` back to `unavailable` on every tick, and the
  release that was working was never handed to the library.
- **Absolute numbering on sequels (FR-A4, 2026-09-17).** `nyaa.absolute_offset`
  is how many episodes ran *before* a catalogue entry, and it is the one input
  to the rule that must never be inferred. It walks `anime.relations` →
  `PREQUEL` through **cached `anime` rows**, adding `episodes` at each hop, and
  answers `None` — declining the whole feature for that entry, which is to say
  leaving it exactly as it behaved before — when any of these holds: the entry
  is a single (`is_single`); a prequel edge that is not a
  `MOVIE`/`OVA`/`SPECIAL`/`MUSIC` (`ABSOLUTE_SKIPPED_FORMATS`) resolves to no
  cached row; that row's format is not `TV`/`ONA` (`ABSOLUTE_COUNTED_FORMATS`
  — a `TV_SHORT`, a null format, anything unclassifiable) or its `episodes` is
  null or zero; that row's `status` is not `FINISHED`
  (`ABSOLUTE_FINISHED_STATUS`; every source normalises into AniList's
  vocabulary on the way in, so there is one spelling — a `RELEASING` season's
  count is an *announced* total, the number likeliest to be wrong, and being
  one out puts the absolute number inside the prequel's own band where the
  season check cannot see it); **two** countable prequel edges sit at one hop;
  the chain revisits a row or exceeds `MAX_PREQUEL_HOPS` (10). Films and OVAs in the chain
  are *skipped* (the walk stops at one rather than reaching around it), which is
  what lets *Jujutsu Kaisen* season two — `PREQUEL` edges to season one **and**
  to *Jujutsu Kaisen 0* — be answered 24 instead of abandoned. Zero is never
  returned: "nothing came before" and "do not use this" are one answer.
  The function is pure and takes an injected async resolver, so the query corpus
  still runs offline; `jobs._prequel_offset` is the database half (AniList id
  first, MAL id second, never one `OR` over both) and `search_release` computes
  it once before the first request, logs at INFO whether an offset applies and
  which, and hands it to `search_for_episode`. `_prequel_offset` **cannot fail
  a search**: `relations` is JSONB written by whichever source answered, so an
  id that is not a number is skipped without a query being issued and anything
  else is caught once, logged at WARNING, and answered `None` — an entry with no
  offset is the documented ordinary outcome, and an exception here would put the
  episode back on the retry schedule over a field the search never needed.
  With an offset, `queries()` adds `"<season-stripped base> - <N+offset>"` and
  the dashless `"<base> <N+offset>"` **directly behind the romaji short forms**
  (padded against the *combined* episode count, so a franchise past 100 is
  written the way a long show is) — but **only where stripping the season
  marker actually shortened the title**: an unmarked sequel whose title names an
  arc (*Made in Abyss: Retsujitsu no Ougonkyou*) has no marker to strip, so its
  "base" is the whole nine-word name and the pair would spend two of ten slots
  on a form nobody writes. The acceptance route below still applies to such an
  entry if one of the forms that *are* asked returns an absolute release.
  `acceptable()` gains one route to a
  candidate: a release whose parsed episode is exactly `N + offset`, that
  **names no season at all**, and whose title clears the same 0.90 bar. A
  release that names a season is judged by the ordinary per-season rule and
  nothing else. `filter_items` then applies the rule a single release cannot
  state: where any season-marked candidate for this episode survives, every
  absolute one is dropped — explicit beats inferred, and a pool holding both
  would let seeders settle it. `Candidate.offset` carries the arithmetic into
  `rank`, whose reasons say `absolute numbering: release 25 = episode 1`.
- **A release is chosen once.** `jobs._pick` skips any candidate whose info
  hash already has a `torrents` row — any episode, any state. A row only
  exists because an earlier attempt *committed* (`search_release` is one
  transaction), so the row means "tried, and it did not produce the episode";
  re-choosing it would re-add the same dead magnet. With nothing left to try
  the episode takes the ordinary "no release yet" path and looks again
  tomorrow. Paired with the filter's new 0-seeder rejection (§6, Nyaa row):
  zero seeders is not a worse candidate, it is a file that cannot be fetched.
- **Batch with selective download (FR-A4/FR-A11, owner 2026-09-18).** After the
  title forms and the group-narrowed forms, **only for a `deep_search` entry**
  and **only when `Search.ranked` is empty** — no acceptable single at all, a
  stricter bar than the narrowing's "fewer than three" — or when the caller
  passes **`with_batches=True`** (below, 2026-10-20) — **the pack is asked
  for**: `nyaa.batch_queries` builds up to three more forms with **no episode
  number on any of them** — `<romaji base>`, `<romaji base> BATCH` and
  `<english base> BATCH` — de-duplicated against the forms already asked, each
  an ordinary paced and cached request counted in `Search.requests` and never
  in `Search.forms`, and all of them inside the same `MAX_REQUESTS` (20)
  ceiling as everything else. This is a **correction of 2026-09-18**: the first
  version re-read the merged pool and claimed it cost no request, which was
  true of *Kimetsu no Yaiba* episode 10 by accident — `10` is a token of
  `1080p`, so its packs matched a numbered query — and wrong of every other
  show. Every form the query builder makes carries the episode number, no batch
  release name carries one, and Nyaa ANDs the words of a query, so a numbered
  search's pool holds **no batches at all**: verified against the live feed,
  *One Week Friends* episode 3 returned 16 results and 0 batches, *Chivalry of
  a Failed Knight* 13 and 0, *Dagashi Kashi 2* 10 and 0. The extra forms come
  **last**, after the narrowing has had the budget, which is the right way
  round — the narrowing is looking for a single and a single beats every pack.
  The three are **reserved**, though (owner, 2026-09-18): the narrowing stops
  once `requests` reaches `MAX_REQUESTS - MAX_BATCH_QUERIES` (17), so a show
  with ten title forms and eighteen narrowed ones asks seven of them and then
  the three packs rather than spending the whole budget on a single that is
  not there — which was exactly the show likeliest to have nothing but packs.
  A film keeps the plain ceiling, since it never asks for a pack, and an
  airing show never narrows at all. The worst case per episode is unchanged at
  20 requests. `nyaa.filter_items(…, batches=True, only_batches=True)` then
  reads the whole pool and `rank`
  orders them by dub, then by how many of the show's **attachable** episodes
  (the set defined below) the release's span covers, then by FR-A3's four
  rules. A batch that
  names no range at all is a candidate whose coverage is settled from its
  contents rather than its name — the one thing FR-A4 could not do before.
  `search_release` then, per candidate in rank order and skipping any hash that
  already has a `torrents` row (`_pick`'s rule): fetches the `.torrent`
  (`NyaaClient.torrent_file` — one paced request, the URL **and the URL the
  answer came from** on nyaa's own host, `Content-Length` and body ≤1 MiB, must
  begin `d`) → `torrents/add` **multipart with the file**, `stopped=true`,
  savepath `downloads/batch/<hash>`, and the client must confirm the **hash**
  (in 5.x's `added_torrent_ids`, or `has()`) rather than merely the success,
  since everything after this is keyed on a string that came out of a feed →
  **`batch.reserve_batch`: the `torrents` row, flushed, before one priority is
  written** → `torrents/stop` (idempotent belt and braces: `add_file` reports
  success for a torrent the client already holds *in any run state*) →
  `torrents/files` → `batch.plan_files` maps each file to an episode with
  `library/parser.parse` on the **basename** (the release name already carried
  the show's identity, so a file only has to carry a number; directory
  components are not evidence, and what saves a franchise pack's `Season 2/-
  01.mkv` is the exactly-one-claim rule rather than its directory;
  `nc`/`batch`/`movie`/`special`/`unknown` and non-video files map to nothing;
  the absolute offset of §5.1a applies through `batch.plan_offset` — the
  candidate's own offset for a pack that named a range, so a per-season pack is
  read per-season, and the **entry's** offset for a pack that named none, which
  is the shape a complete-series rip of an absolutely numbered sequel comes in;
  **exactly one** file for *the* searched episode or the batch is refused, while
  a free rider the pack does not hold is dropped with a log line) →
  `filePrio priority=0` for **every** index, then `priority=1` for the wanted
  ones → `torrents/files` **read back and verified**
  (`batch.verify_selection`: nothing selected that was not asked for, nothing
  asked for left off, and the names, sizes and count unchanged) →
  `torrents/start`. Adding the file rather than the magnet is the whole of the
  byte guarantee: `filePrio` is refused while the client has no metadata, so the
  magnet route has a window and this one has none — **no unwanted file is
  downloaded**, pieces straddling a file boundary being the only overlap and
  never written as a file. **Reserving before selecting is what the race turns
  on**: two searches for two episodes of one finished show both get past the
  hash check (neither has committed), and with the old order the loser would
  have run `filePrio 0` over every index of a torrent the winner had already
  selected and started; now its insert raises `batch.BatchTaken` before it
  touches the client's selection, the job retries and `claim_existing` attaches
  it to the winner's pack. A refusal deletes the torrent, which has fetched
  nothing (since M21 except the one pack the search's fallback keeps stopped
  for a person's file pick, §5.2 step 4), and **what it remembers depends on whether the answer could change**:
  files that could not be identified, a listing the client could not describe in
  full, more files than `MAX_TORRENT_FILES`, or a blob whose hash was not the
  advertised one keep the row as a `qbit_state = 'unreadable'` tombstone
  (`batch.mark_unreadable`, in `DECIDED_STATES`) so the same pack is not fetched
  and read again every six hours for every episode of the show; a read-back the
  client disagreed with, an empty listing and a `.torrent` Nyaa would not hand
  over leave no row at all. An *exception* from the client propagates — the
  runner retries, `add_file` is idempotent, and a stopped torrent with no
  selection is holding nothing in the meantime. Which episodes a pack is taken
  for is `batch.targets`: the one being searched for, plus every other episode
  of the show that has a live want, is **`wanted`** (not `searching` — that one
  has a `search_release` of its own on the other slot and could end up with a
  single *and* a batch claim), holds no other live claim, **and** is inside the
  span the release's own name claims — so a pack of 1–12 is never refused for
  failing to hold episode 20, and the second want costs one more index in a
  request Arc was making anyway. The same set is what `rank`'s `covered_wanted`
  counts, so a pack is never preferred for covering an episode it will not be
  asked to serve. `batch.claim_existing` is checked **before Nyaa is asked at
  all**, so episode 11 attaches to episode 10's batch for zero requests: it
  turns the `torrent_files` row on, **clears the row's `progress` and
  `completed_at`** (what was known about the last copy of this file is not known
  about the one being asked for now — kept, they would tell the job there is
  nothing to fetch, tell the poll the pack is settled and tell the hand-off to
  look for a file retention has deleted), takes `searching → downloading`
  (through `searching` where the episode was only `wanted` — the state machine
  grows no shortcut for this) and enqueues `qbit_reselect`; it will not attach
  to a
  torrent in `DECIDED_STATES` **or** `missing`, since neither is going to
  complete another episode's file. `ux_torrent_files_one_wanted_per_episode`
  resolves the other direction of the race. Every later change to a batch's
  selection goes through the **`qbit_reselect` job** (priority 60, deduplicated
  per torrent), for the same two reasons `qbit_cancel` is a job — the reconciler
  and the sweep must not hold a transaction across an HTTP call, and an
  unreachable client must not fail them. **The rows are its instruction and the
  payload is only which torrent**, which is what makes it idempotent and its
  per-torrent dedupe key right: two episodes of one pack changing in the same
  moment is one selection to write. It writes nothing at all unless the client's
  listing still matches the rows (`batch.listing_mismatch` — same count, same
  name at each index; a disagreement is an `ERROR` and a no-op, because
  `filePrio` takes an index and nothing else, so 1 written against a moved
  listing fetches a file nobody asked for), then `priority=0` for the rows now
  off **before** `priority=1` for the ones now on (fewer selected in between,
  never more), then `batch.disposition()`: **KEEP** → `torrents/start`, or
  `torrents/stop` where every wanted file is already in (there is nothing to
  fetch and Arc does not seed); **STOP** — nothing wanted now, but a file maps
  to an episode of a show somebody still has `watching`, `planned` **or
  `on_hold`** (`batch.LIVE_STATUSES`, spelled out rather than imported since the
  reconciler will import this module, and deliberately *wider* than
  `wants.WANTING_STATUSES`: that set answers "fetch more of this?", to which an
  on-hold show is no, and this one answers "could this ever be wanted again?",
  to which a paused viewer is yes — owner, 2026-09-18) → `torrents/stop`
  and the row is **kept**, so the next episode of that show attaches to it for
  zero Nyaa requests; **DELETE** — every such entry completed, dropped or gone,
  or no file maps to an episode at all (a pack the parser could make
  nothing of, or whose episodes have left the catalogue) →
  `torrents/delete(deleteFiles=true)` and the `torrents` row goes with
  `torrent_files` cascading, deleted rather than kept as a tombstone because
  there is nothing *wrong* with this pack and barring it from a future pick
  would be `qbit_cancel`'s own mistake. `disposition` is one function because
  four paths take a file away — a want withdrawn, a want attached, retention,
  a rejected member — and each knows only why its own file went. **How those
  paths take it away is `acquisition/claims.py`** (2026-09-18): three functions
  — `live_claim`, `release_files`, `enqueue_reselect` — in a module that reaches
  nothing but the models and the queue, because the reconciler, the review's
  reject and the retention deleter all need them and all three are imported
  from packages `batch` itself reaches through the parser and the ranker, so a
  module-level import of `batch` from any of them closes a catalogue → library
  → acquisition circle. `wants.cancel_if_unwanted` takes a **new branch before
  its two writes**: an episode whose live claim is a `torrent_files` row
  un-wants that row, takes the same `downloading → not_wanted` edge, enqueues
  `qbit_reselect` and leaves `torrents.qbit_state` alone — a batch is never
  marked `cancelled`, because that mark is `qbit_cancel`'s mandate and
  `qbit_cancel` deletes with files. `qbit_cancel` itself is unchanged and cannot
  reach a pack (it selects on `episode_id` *and* `cancelled`, and a batch row
  matches neither), so the cancel job the reconciler queues alongside simply
  finds nothing. The single path is byte for byte what it was, and
  `release_if_unwanted` is untouched — it only acts on states with no bytes.
  `samples.cancel_sample` inherits all of it through the same two helpers.
  `reject.reject_download` gains the mirror branch: `episode_id_of` answers
  `None` for `downloads/batch/<hash>/…` by design, so `batch_member_of` reads
  the `(info hash, path inside the torrent)` pair out of the same layout and
  finds the one `torrent_files` row it names; the episode goes `unavailable`
  with `WRONG_FILE` exactly as today, the shared torrent is **never** marked
  `rejected` (that would strand every other episode's file), and this is the one
  caller that also **clears `episode_id`** on the row — the batch's equivalent
  of what `rejected` does for a single, without which FR-A6's fortnight of
  retries would be handed the identical file back by `claim_existing` every day.
  Cancel and retention keep it, which is what makes changing your mind free.
  Retention is §5.7. The stall rules
  are **unchanged**: the
  torrent is started only after its selection is written, so it never sits in
  `metaDL` and `time_active` clocks it exactly as it clocks a single.
  **A pack preferred to a single on seeders** (FR-A4, owner 2026-10-20).
  `search_release` reads `rules.batch_prefer_ratio` (default 3, 0 = never) next
  to `batch_fallback` and calls `search_for_episode(…, with_batches=fallback and
  ratio > 0)`: the gate becomes `deep_search and not single and (not ranked or
  with_batches)`, so the three `batch_queries` forms are asked beside the
  singles of a finished show (cached ten minutes, so a show's siblings share
  them) and `Search.batches` is filled beside `ranked`; the default `False`
  leaves every other caller byte-identical. After `_pick` returns a single and
  before `_drop_held`/`_record_torrent`, `jobs._prefer_batch` filters
  `found.batches` — `resolution_rank <= 1`, no dub over a subbed single, a
  trip-only episode's `trip_pack_min_seeders` floor — and keeps those
  `nyaa.batch_beats_single(batch, chosen.item.seeders, ratio=)` accepts
  (`ratio > 0`, `seeders >= BATCH_PREFER_MIN_SEEDERS` (4), `seeders >= ratio ×
  single`), each given a reason with `dataclasses.replace` ("preferred to a
  single with 12 seeders (76 ≥ 3×12)"), and hands them in rank order to the
  same `_take_batch` sequence with `over_single=True`, under which a range-less
  pack whose plan cannot find the episode is abandoned **without** a tombstone
  (as the trip branch already does), since its name never claimed it. Started → `_drop_held` and return (no
  `_queue_live_if_demanded`: a batch waits, FR-P8; the episode reads
  downloading through `batch.start_downloading`). Not started →
  `batch.claim_existing` once more (a sibling's search may have taken one of
  these packs since this one began, so `_add_stopped` skipped it as already
  tried; otherwise it finds nothing); then the log line `preferred batch not
  taken` and the single is recorded and added as before, in the same run.
  Every evaluation logs the comparison (single title and seeders,
  `best_eligible_seeders` after the filters, the ratio, the outcome). The
  no-single fallback (`chosen is None`) is offered `found.batches` **only when
  `ranked` is empty**: with every single already tried it schedules the
  ordinary retry rather than taking a pack none of these checks has seen. `claim_existing` and the remembered
  release still run before any search. **A stalled pack** now puts every pending episode straight back to `wanted`
  (`_retry_stalled_pack_episodes`, widened from the trip-only
  `_retry_trip_episodes`): a trip-only one at `TRIP_SEARCH_PRIORITY`, any other
  at `_search_priority`'s answer; the `stalled` row bars the hash, so the retry
  takes the single. Whether the pack holds a library file (`holds_files`)
  decides only stop versus delete, not the retry. A `manual` pack (FR-A13)
  skips the retry for its non-trip-only episodes, which keep `MANUAL_STALL`'s
  sentence and FR-A6's daily retry.
  `settings.batch_fallback` (bool, default true, FR-D2) is the kill switch and
  gates **both** the pick and the attach — enabling a file in a pack Arc already
  holds is still fetching more — while a pack already downloading finishes the
  episodes it holds claims for; off, every other path is byte-identical. The log
  line `batch chosen` carries the files, the wanted count, the free riders the
  pack did not hold and `wanted_bytes` beside `total_size` in human units ("28
  files, 1 wanted, 0.4 GB of 10.9 GB"), which is the sentence that proves
  FR-A4's spirit is intact; an episode whose candidates were all *skipped*
  rather than read keeps FR-A6's ordinary reason rather than claiming Arc could
  not identify anything. **The poll finishes a pack one file at a time.**
  `poll_qbit` keeps its original query for singles — `WHERE episode_id IS NOT
  NULL`, which the inner join already said, so that loop is byte for byte what
  it was — and adds a **second loop** over the batch rows (`kind = 'batch'` and
  no `qbit_state` Arc has decided about, `stalled` deliberately included so an
  undelivered delete is retried as a single's is), both reading the same one
  `torrents/info` answer. There an episode is complete when **its file** is:
  one `torrents/files` per *in-flight* pack writes `torrent_files.progress` per
  index (matched by `file_index`, the client's own numbering, never by
  position), and a wanted file crossing `COMPLETE_PROGRESS` gets `completed_at`
  and takes the **ordinary** hand-off for its own episode —
  `host_path(torrents.save_path + '/' + torrent_files.path)` rather than
  `largest_video`, which inside a pack is another episode — then `downloading →
  downloaded → matching` and `expected = [anime_id, number]` exactly as a single
  does, with no new state-machine edge anywhere. The hand-off is driven by the
  **row** rather than by the listing, so a file that is complete but not yet
  readable leaves its episode at `downloaded` and is retried on the next poll
  with no further request. A **settled** pack — every wanted row complete and
  the client reporting it stopped (`jobs.SETTLED_STATES`, 5.x's two names and
  4.x's two) — makes **no** `torrents/files` call at all, so a shelf of finished
  packs waiting to serve the next episode costs nothing per minute. A pack is
  complete when every **wanted** file is: `torrents.completed_at` is set and it
  is **stopped and kept**, whatever `QBIT_SEEDING` says (that switch is about
  giving something back; this is a torrent with nothing left to fetch) and never
  deleted here. The two failures are the single's, applied to the rows rather
  than to one episode: `stall_reason` is unchanged and reads the pack's own
  `torrents/info` row, and a pack that has vanished from the client is the same
  statement one step on — either way it is the **wanted and not yet complete**
  rows that are un-wanted and whose episodes go `unavailable` with the stall
  sentence or "removed from the torrent client", while a file already handed off
  is left exactly as it is (its episode is past `downloading`). The un-want is
  not bookkeeping: `ux_torrent_files_one_wanted_per_episode` allows one live
  claim per episode, so a row left wanted against a dead torrent would refuse
  that episode its next pack. **A stall deletes with files only what the library
  is not already using** (owner, 2026-09-18): for a single "the files go with
  the torrent" is safe because the only file is the one that never arrived, but
  one of a pack's episodes can be `ready` and playing while another's swarm
  dies, and `deleteFiles=true` would take that file out from under the library
  and leave a `media_files` row pointing at nothing. So a pack holding **any**
  row with `completed_at` is *stopped* and kept with its `stalled` row — those
  bytes are retention's per-episode decision (FR-T1) and `disposition`'s — and
  only a pack that has handed nothing over goes through the same
  `DELETE_ON_SIGHT` delete the singles use. The same is re-decided on every
  later poll, since a `stalled` row stays in the query. And **the poll is the
  reconciler for a pack's selection** (2026-09-18, superseding "a file switched
  off in the Web UI is left off"): any file whose `wanted` disagrees with what
  the client says is selected is logged at `WARNING` and the pack is queued for
  `qbit_reselect`, whose instruction is the rows. The direction that forces it
  is not the operator's but Arc's own — `enqueue` deduplicates against
  **running** jobs as well as pending ones, so a want changing while a
  re-selection is mid-flight is dropped and the running job writes the stale
  answer with nothing left in the queue to correct it. One query a minute makes
  that self-healing, and it costs a file an operator turned off by hand being
  turned back on, with a line in the log saying so.
- **Trip packs (FR-A12 with FR-A4/FR-A11's trip amendment, M19 T5, owner
  2026-10-05; tightened after review 2026-10-06).** For a trip on a finished
  show the pack is asked for **first** rather than last. A trip-only search of
  a finished, non-film show with `batch_fallback` on first takes
  `pg_advisory_xact_lock(TRIP_PACK_LOCK_KEY, anime_id)` (held to commit, so
  the show's trip searches pick packs in turn and a sibling's
  `claim_existing` sees the pack the previous one took). `search_release`
  then builds a `jobs.TripPass(cover, need)` and a
  `nyaa.PackPreference(take, numbers, need)` when
  `jobs.trip_pack_need(wanted, attachable)` answers: `wanted` is the show's
  trip-only episodes still `wanted`/`searching`, `attachable` the trip ones
  `_attachable` lets this search take along (`cover`); `None` below
  `trips.names.TRIP_BATCH_MIN` (4) wanted or below two attachable, else
  `min(4, attachable)`. `search_for_episode(…, prefer=…)` asks the three
  `batch_queries` forms before any title form (inside `MAX_REQUESTS`) and
  offers `take` every pack whose **name** range covers ≥ `need` of `cover`,
  or names no range. `take` is `_take_batch(…, trip=, prefer=True)`:
  a pack whose contents an earlier trip search of the show already read and
  found wanting is skipped unfetched (`_PACK_MEMO`, process-local,
  `(anime, hash) → episode numbers`, 6 h); a **rangeless** pack must hold ≥
  `need` of `cover` by its file list or it is **held** — still stopped, its
  `torrents` row reserved, its listing kept (`_Held`) — for the same search's
  fallback, which takes it without a second fetch or add; packs held and not
  taken are deleted (no tombstone) when the search ends (`_drop_held`). In
  any trip search a rangeless pack that does not hold the searched episode is
  deleted without a tombstone and not counted as refused. Every pack take
  (trip or not) re-reads its targets `FOR UPDATE SKIP LOCKED` with
  `populate_existing` just before the selection is written
  (`_lock_targets`): a free rider another job holds or that is no longer
  `wanted` is dropped and the plan rebuilt; if the searched episode itself
  is no longer `searching` the pack is deleted. A pack taken ends the search
  (`Search.pack_taken`, `forms` = the pack forms asked); otherwise the
  ordinary search continues on the same pool and request count, the
  narrowing reserving nothing and the fallback not asking the forms again.
  The first search's `_attachable` selects every trip episode (all `wanted`
  since the trip was made); the siblings then find theirs `downloading`, or
  attach through `claim_existing`, with zero Nyaa requests. A pack taken only
  for trip-only episodes goes to the bottom of the client's queue
  (`_to_the_back`); it comes back to the top (`QbitClient.top_prio`,
  `torrents/topPrio`) when `qbit_reselect` starts a pack with an in-flight
  file for a non-trip-only episode and some file for an episode a trip asked
  for, and — for a single or a pack whose episode stops being trip-only —
  through the `qbit_top_prio` job (`QBIT_TOP`, priority 60, deduplicated per
  episode), queued by the reconciler for each `downloading` episode in
  `WantsResult.untripped` (trip-only before the run, not after). With
  `prefer=None` — an airing show, a non-trip search, the switch off, too few
  — `search_for_episode` is byte-for-byte what it was.
  **Well-seeded packs only (owner incident 2026-10-06).** `PackPreference`
  carries `min_seeders`, read from the `trip_pack_min_seeders` setting
  (`trips.rules.trip_pack_min_seeders`, default 10, clamped 1..500). After
  the pack forms, packs whose listed seeders are below it are dropped; if any
  pack is left, the title forms (`queries`) are asked **then** — once; the
  later loop is skipped — and the singles ranked by FR-A3, and a pack is
  offered only if `nyaa.pack_worth_preferring(pack_seeders, best_single,
  min_seeders)`: ≥ `min_seeders` and the top-ranked single (`ranked[0]`, none
  → no limit) has fewer than `SINGLE_SEEDER_RATIO` (3) × its seeders.
  Resolution is not compared. `Search.forms` for a taken pack counts the pack
  and title forms asked. Nothing offered → the ordinary path continues on
  the same pool (singles; FR-A11's batch fallback when no single is
  acceptable or a pack far outseeds it). **A stalled trip pack**: `_poll_batch`'s stall branch (the pack is
  deleted with its files when it handed nothing off, stopped and kept
  otherwise) calls `_retry_stalled_pack_episodes` (until 2026-10-20
  `_retry_trip_episodes`; it now retries every pending episode unless the
  pack was chosen by hand, see the batch bullet): each pending row's episode that is trip-only and
  now `unavailable` (after `_give_up_on` released its claim) is moved to
  `wanted` through `wants.start_search(retry_now=True,
  priority=TRIP_SEARCH_PRIORITY)`. The pack's `torrents` row stays `stalled`
  (later `missing` once the client no longer lists it): both are in
  `batch.UNATTACHABLE_STATES`, so `claim_existing` never re-attaches, and
  `_add_stopped` skips any hash with a row, so the retry takes singles. A
  pack that has handed something off keeps the old ending (stopped, episodes
  `unavailable`). **No thin pack by any route for a trip-only search**:
  `search_release` reads `trip_only` and `min_seeders` once;
  `batch.claim_existing(…, trip_min_seeders=)` then also requires
  `coalesce(torrents.seeders, 0) ≥ min_seeders` (seeders recorded at pick)
  and refuses `STOPPED_UNFINISHED_STATES` (`stoppedDL`, `pausedDL` — what a
  cancelled trip's pack becomes under `disposition` STOP); and FR-A11's
  fallback drops batches listed below the floor — none left → `_schedule_retry`
  with `batch.THIN_PACK` ("only a thinly seeded pack"). Non-trip searches call
  both exactly as before.
- **Stalls, errors and missing files.** `stall_reason` also treats the client's
  own `error` and `missingFiles` states as a stall (2026-09-18), with no
  threshold — they say the client has stopped, not that it is making slow
  progress — and with FR-A6's ordinary retry behind them, because a different
  release may work where this one did not. A finished torrent is still never a
  stall whatever state it is in. Reachable for a single all along and made
  likely by packs: retention unlinking one episode's file out of a pack the
  client is still running is exactly how a torrent reaches `missingFiles`, and
  every other episode in it would otherwise wait in `downloading` for ever.
- **Cancelling (2026-09-13).** The reconciler's release step has a second half.
  `wants.release_if_unwanted` returns a `wanted`/`searching`/`unavailable`
  episode to `not_wanted`; `wants.cancel_if_unwanted` does the same for a
  `downloading` one — marking every one of its `torrents` rows `cancelled` and
  taking the `downloading → not_wanted` edge — and the client-side removal is a
  **`qbit_cancel` job per episode**, queued after the flush. A job rather than
  a loop inside `compute_wants` for two reasons: the reconciliation holds a
  transaction and must not hold it across an HTTP call, and a client that is
  not answering must not be able to fail it (the job carries that risk, with
  the runner's backoff behind it). The job deletes only the hashes whose row
  says `cancelled`, so an episode wanted again in the seconds in between keeps
  the release its new search has just chosen — and, for the same reason, the
  reconciler marks only rows that do *not* already carry a decision: an older
  `rejected` attempt beside the live one is holding the file somebody is
  looking at in review, and `qbit_cancel` deletes with files. After a
  successful delete the job **deletes the `torrents` rows** it just cancelled,
  because a row bars its release from `_pick` for ever: right for `stalled`
  and `rejected` (tried, failed) and wrong for a cancel, where a change of
  mind a minute later would otherwise have cost the episode the best release
  on Nyaa. Nothing references them by then — the episode is `not_wanted`, the
  torrent is out of the client and its files are gone. Episodes from
  `downloaded` onwards are untouched: those bytes have landed and are
  retention's (FR-T1). `qbit_state` values that are Arc's own decisions
  (`rejected`, `stalled`, `cancelled`; `qbit.DECIDED_STATES`) are never
  overwritten by a poll, in either direction. `samples.cancel_sample` calls
  the same two helpers, so pressing Cancel mid-download stops it now rather
  than at the next tick.
- **Samples (FR-A8, M16; retired 2026-11-03, M21 — folded into the demand:
  the route answers 410, the button goes, and what follows describes the
  rows still being read until they end).** `POST /api/anime/{id}/sample` writes one `wants`
  row with `sample = true` on the show's lowest-numbered episode, **starts the
  search there and then** and enqueues `compute_wants`; nothing else about
  acquisition changes, and no list entry or MAL write is involved. The route
  does not copy the reconciler's rule: the per-episode halves of
  `_start_searches` are the public `start_search()` (STARTABLE check, the
  `UNAVAILABLE_RETRY` gate — skipped here with `retry_now`, because a person
  who has just asked is not the fifteen-minute sweep — the `wanted`
  transition and the deduped `search_release`) and `release_if_unwanted()`
  (RELEASABLE and no live want of any user → `not_wanted`), and both the
  reconciler and the two sample routes call them. So the episode row tells the
  truth as soon as the page re-reads instead of after the next tick — and for
  ever, if acquisition happened to be paused. Paused still means paused: the
  episode reads `wanted` and `search_release` requeues itself without touching
  Nyaa. `DELETE` drops the row(s) and calls `release_if_unwanted`, so an
  episode nobody else wants goes back to `not_wanted` immediately while one
  that is already downloading is untouched. `arc/services/acquisition/samples.py` owns the
  three refusals (no episodes cached, episode 1 unaired per
  `catalog.airing`, the show already `watching`/`planned`, whose own window
  wants episode 1) and hands each up as the sentence the 409 carries. A second press with a
  sample already live answers that same sample and writes nothing (one sample
  per (user, show): "the lowest-numbered episode" is not a stable answer, and
  Cancel drops every live sample row on the show rather than one). The reconciler reads
  a sample off the row rather than off a list: a **live** sample whose
  (user, show) is not watching/planned **and whose episode its user has not
  completed** is added to `desired` as it stands, so it is never shelved as
  "no longer watching"; a sample on a followed show is governed entirely by
  the window like any other want; a sample its user has *watched* leaves
  `desired` and is shelved, which is the only ending available on a show that
  is on the list as `completed`/`dropped`/`on_hold` (FR-S4 leaves an existing
  entry's status alone, so the show never joins `wanting`, and FR-T2 will not
  drop a want whose user has watched the episode — without this the bytes
  would be pinned by a live want forever); and a **dropped**
  sample outside the window is left exactly as it is — cancelled
  ("sample cancelled") or stale (FR-T2) — because FR-T2 is a sample's
  intended end and re-labelling it `REASON_NOT_WANTING` would hand it back
  that reason's unconditional revival. Pressing the button again is the only
  way back, and it clears the drop itself.
- `episodes.state` is written only by `acquisition/states.transition()`,
  which enforces the spec §6 table and logs every edge. Extra edges beyond
  the diagram: `searching → not_wanted` (want vanished mid-search),
  `matching → unavailable` (delivered file rejected in review),
  `wanted|unavailable → not_wanted`, and `downloading → not_wanted`
  ("nobody wants this episode": the cancel above, the one place the reconciler
  reaches into work in flight). One process-wide Nyaa client keeps the
  pacing and cache shared across concurrent searches.

**Manual release choice (FR-A13, owner 2026-10-06).** `services/acquisition/
manual.py`, routes in `api/manual_release.py`. A person can point an episode they want — or their active trip — at a release of
their choosing: one of Arc's own candidates, or a pasted magnet / Nyaa link.
It is not a "download anything" door: the scope is an episode the caller has a
live want on (any live want — window, walk, demand, sample — or trip; otherwise 404) or the caller's own active
trip's `pending` episodes, and only episodes with nothing landed
(`not_wanted`/`wanted`/`searching`/`downloading`/`unavailable`) are touched.

- **Listing** (`GET /api/episodes/{id}/releases`, `GET /api/trips/{id}/releases`):
  `manual.gather_pool` asks the same forms inside the same budget as
  `search_for_episode` — title forms, the group-narrowed forms for a finished
  show (stopping `MAX_BATCH_QUERIES` short of `MAX_REQUESTS`), then the batch
  forms (for any non-film show, whether or not a single was found) — through
  the process's shared, paced, cached Nyaa client. `manual.classify` runs
  `nyaa.acceptable(…, batches=True, why=[…])` over every result: accepted ones
  are ranked by FR-A3 (`nyaa.rank`; singles first, packs first for a trip),
  the rest follow by seeders with the filter's own sentence as `reason`
  (`acceptable` gained an optional `why` list that collects it; nothing else
  changed). Three facts are added: a hash with a decided `torrents` row
  ("Arc already tried this release and it stalled", …), a pack below
  `trip_pack_min_seeders` for a trip scope or a trip-only episode ("a thinly
  seeded pack"), and the release the episode is downloading now (`current`).
  A result whose title is another show is kept for link resolution but not
  listed. `covers` is the caller's wanted episode numbers a release would
  serve (null for a pack naming no range). A name that is not one numbered
  episode — a range, a BATCH marker, or no number at all — is `kind = batch`
  and is only ever taken file by file. One live search per (user, scope) per
  60 s (`SEARCH_EVERY`); inside the minute the remembered list is answered
  (`cached: true`). Lists live in process memory for an hour (the API runs
  one worker, like the login limiter); candidate ids are
  `sha256(info_hash)[:16]`.
- **Choosing** (`POST …/release {candidate_id} | {link}` → 202
  `ReleaseChosenOut`). Refused while paused (409 `acquisition_paused`) or
  storage-held (409 `storage_held`), a pack while `batch_fallback` is off
  (409 `packs_off`). A link is a magnet (`btih` hex or base32) or an `https`
  URL on **nyaa.si or the host of `NYAA_URL`** with path `/view/<id>` or
  `/download/<id>[.torrent]` — anything else 422 `host_not_allowed`/`bad_link`
  before a request is made; only the numeric id is kept and the `.torrent`
  URL is rebuilt on `NYAA_URL`, so `NyaaClient.torrent_file`'s own-host checks
  apply. A magnet is accepted only when its hash is in the scope's pool (a
  magnet has no file list; taking an unknown one would fetch its whole
  payload) — 422 `magnet_unknown`. A Nyaa link found in the pool resolves to
  that item; otherwise the `.torrent` is fetched and `manual.torrent_identity`
  (SHA-1 of the bencoded `info` dict, plus its `name`) gives the hash, and it is
  taken file by file whatever its name says. A hash that already has a decided
  row is 422 `already_tried`; the episode's own live single 422
  `already_downloading`. The episodes are locked `FOR UPDATE SKIP LOCKED`; one
  held by a running search is 409 `busy`.
- **Replacement**, in the request's own transaction, using the reconciler's two
  paths: a single being downloaded is marked `cancelled` and `qbit_cancel` is
  queued (removed with its partial files after the commit); a pack's claim is
  given back with `claims.release_files` (→ `qbit_reselect`, `batch.disposition`).
  The episode goes `downloading → not_wanted → wanted` (the machine's existing
  edges) and on into the new download. Then: a **single** is recorded
  (`manual = true`) and added as a magnet like `search_release` adds one
  (trip-only → `bottomPrio`), the episode `searching → downloading`; a **pack**
  is fetched, added stopped and listed by `jobs._add_stopped`, the scope's
  episodes it holds exactly one file for are worked out with the same
  `batch.plan_files` (none → the pack is deleted while stopped, 422
  `pack_selects_nothing`; for an episode scope the episode itself must be one
  of them), only those are released, and the pack is handed to
  `jobs._take_batch` as an already-held pack (`TripPass.held`) with
  `attachable` = those episodes plus, for an episode scope, the caller's other
  `wanted`, unclaimed episodes of the show — never another user's — so
  `_lock_targets`, `filePrio` all-off then on, `verify_selection` and only then
  `torrents/start` run unchanged (FR-A11); a pack Arc **already holds** (live
  `torrents` row) is attached to file by file like `batch.claim_existing`
  (→ `qbit_reselect`). Every refusal rolls the whole transaction back, so the
  old download is untouched; `BatchAttempt` gained `reason` and `torrent` so
  the 422 can say why. A trip's episodes the chosen pack does not hold keep
  what they had; the ones it holds are switched to it even when another
  user's single of the same episode was nearly done (documented in FR-A13).
- **Hardening (review, 2026-10-06)**: no transaction is held across a Nyaa
  request — the list's search and the `.torrent` fetch each end the (read-only)
  transaction first, and a pack's `.torrent` is fetched once, before any
  episode lock (`jobs._add_stopped(blob=…)`). Live searches are deduplicated
  per (user, scope) and limited to one in flight and three a minute per user
  and two process-wide (429 `search_running`/`too_many_searches`/
  `searches_busy`). A result classified as another show is refused by id,
  magnet or link (422 `wrong_show`), and a pasted `.torrent` outside the pool
  must have a name scoring ≥ `TITLE_THRESHOLD` against the show. The bencode
  reader is iterative and strict (ASCII-digit lengths, bounded values and
  depth). A hash handed to the client by a refused choice, or one whose
  commit failed, is deleted with its files (`manual.discard_added`); two
  choices of one hash at once → 409 `busy`. `search_release` now loads its
  episode `FOR UPDATE` with `populate_existing`, so a search whose row was
  stale cannot overwrite a manual choice committed meanwhile.
- **After**: `torrents.manual = true`. Nothing automatic replaces a manual
  choice on its own (a downloading episode is not searched); the stall rule
  applies unchanged and the episode's reason reads "the release you chose
  stalled: …" (`jobs.manual_stall`). Every choice is logged (`release chosen
  by hand`: user id, episode or trip id, info hash, kind, episodes). Nothing
  here reads or writes a list entry, a want or MyAnimeList.
- **Client**: the show page's episode row gets a "⋯" menu with **Change
  release…** for an episode the viewer wants (`EpisodeOut.wanted_by_me`) and
  nothing has landed for; the trip panel gets
  **Choose pack…**. Both open `ReleaseSheet`: the current download, the
  candidates (name, single/pack, resolution, size, seeders, "covers 1–12",
  the reason Arc would not take it), a paste box and **Use this release**;
  refusals are the server's `detail.message`. `ReleaseOut.manual` marks the
  row's release.

**Remembered release and seeder warning (M20 T9, FR-T3, FR-A6, FR-A16,
owner 2026-10-13).**

- **Evicted state.** `qbit.QBIT_EVICTED = "evicted"` is in `DECIDED_STATES`
  (a poll never overwrites it and never calls it `missing`) but not in
  `DELETE_ON_SIGHT` (retention already deleted it). Retention writes it
  (§5.7); nothing else does.
- **Re-fetch before Nyaa.** `search_release`, after the pause/hold checks, the
  `FOR UPDATE` re-read, the live-want check, the move to `searching` and
  `batch.claim_existing` (a pack Arc holds serves the episode first, so no
  bytes are fetched twice), asks `jobs._remembered(episode)` — the newest `kind = 'single'` row of the episode
  with `qbit_state = 'evicted'` (by `evicted_at`, then id). If there is one,
  `_refetch` re-adds it (`qbit.add` with the stored magnet, or
  `magnet:?xt=urn:btih:<hash>` / `urn:btmh:1220<hash>` when the row has none;
  the client already holding the hash is `add`'s 409-then-`has` path, so a
  retry is safe), sends a trip-only episode's torrent to the back as a fresh
  pick would, sets `qbit_state = "added"`, `progress = 0`, `completed_at =
  null`, `seeders = null` (the next scrape writes the current count),
  `added_at = now`, moves the episode to `downloading` and logs
  `re-fetching the remembered release`. Nyaa is not asked anything. The manual
  release sheet refuses an evicted hash with "Arc will fetch this release
  again on its own" (`manual.TRIED`). `evicted_at` is **kept**: a live row with
  `evicted_at` set is a re-fetch. A stalled, rejected, cancelled or unreadable
  release is never remembered (retention deletes those rows; a stalled
  re-fetch stays `stalled` and `_pick` keeps skipping its hash).
- **Fast fallback for a re-fetch.** `poll_qbit` no longer loads `evicted`
  rows at all (they have no torrent in the client and grow with every
  eviction). For a single row with `evicted_at` set, `stall_reason` runs as
  before and, when it finds nothing, `jobs.refetch_stall_reason` (pure; the
  same `time_active` clock and exemptions) gives up after
  `REFETCH_DEAD_MINUTES = 15` (module constant) on a re-fetch that has fetched
  **nothing** (`progress <= 0`): "no metadata after 15 minutes" in
  `METADATA_STATES`, and in `ACTIVE_DL_STATES` "the remembered release has no
  seeders left…" for a dead swarm or "no bytes after 15 minutes" otherwise
  (covers a never-scraped hash-only re-add). Any progress leaves it to the
  ordinary thresholds, so one 0/0 scrape cannot delete a 90 % re-fetch.
  **Any** stall reason on a re-fetch takes the fast branch: the existing path
  — row `stalled`, torrent deleted with its files after the flush — then the
  episode passes through `unavailable` to `wanted` with
  `wants.start_search(retry_now=True)` and a `search_release` enqueued at once
  at the priority of the episode's last search job (`_search_priority`;
  default 150). A first fetch (no `evicted_at`) keeps the ordinary rules.
- **Seeders.** The first fetch writes Nyaa's count (`_record_torrent`, as
  before); `poll_qbit` overwrites `torrents.seeders` with `swarm_seeds` whenever
  the tracker has been scraped, for a single it has not decided about and for
  an undecided pack (`_poll_batch`). While Arc seeds a finished episode the
  tracker's count includes Arc itself.
  `episode_extras` reads `min_seeders_warn` once per page
  (`EpisodeExtras.min_seeders_warn`) and the pure `few_seeders(release,
  threshold)` decides: a **live** torrent (state null or not decided and not
  `missing`) with known seeders below a non-zero threshold. `EpisodeOut` gains
  `few_seeders` (bool) and `seeders` (the live torrent's count, else null), set
  on the show page and the player's payload; elsewhere the threshold is 0.
  `torrents_for` skips `evicted` rows, so an evicted episode's row shows no
  release, as before T9. Client: the row's "Few seeders (2) — pin this show to
  keep it" line with a **Pin** button calling `useSetPinned` (FR-T8); pinned →
  "Few seeders (2)" alone.

### 5.2 Ingest and match
1. `ingest_file` (a function, called by `library_scan` and by the poll's
   hand-off — not a job type of its own): create `media_files`, ffprobe it,
   parse filename.
   The scan's fence (`ingest.in_flight`, FR-L1) also holds every file under
   `<downloads>/batch/<dir>/` whose `<dir>` is no `torrents` row's hash
   (`InFlight.batch_root`, M20.4): a search adds and starts a pack before its
   transaction commits, and such a directory is never the library's. Each
   such directory is logged once per process and does not by itself make the
   "library scan finished" line fire.
2. `match_file`: candidates = expected episode (if Arc downloaded it, prior
   0.6) ∪ local anime cache fuzzy hits ∪ AniList search hits. Score =
   weighted title similarity (token-set ratio over romaji/english/synonyms),
   episode plausibility (number ≤ episode count, season alignment), year and
   format agreement, group/prior. Confidence ≥ 0.85 → link, state `matched`,
   enqueue `transcode`. Otherwise `review_state = pending`; optionally enqueue
   `llm_suggest_match`, which asks a model for the most likely candidate + one
   line reason using structured output; stored for the review UI only.
3. The parser and scorer are pure functions with a corpus-driven test suite.
4. **Pack pick (M21 T7, spec FR-A4, FR-A11, FR-D4).** In
   `acquisition/jobs.py` (the batch refusal near `_abandon`), when a pack is
   refused permanently for identification — "k files claim" / "no file is",
   never "too many files" — and nothing is chosen, the best such pack is
   kept **stopped with nothing selected** (no `delete_files`), its
   `qbit_state` set to `awaiting_pick`, `torrent_files` rows written for its
   video files (the parser's reading in `episode_id`, `wanted = false`), a
   `pack_picks` row inserted, and the episode moved to `unavailable` with
   the reason "the pack's files need a person's pick (Review)" (the legal
   edges checked in `states.py`). Every other refused pack keeps its
   `unreadable` tombstone. `POST /api/review/packs/{id}/pick {file_index}`:
   under the want lock re-check `awaiting_pick` and a live want (409
   otherwise, and for a second pick), set the file's `episode_id` and the
   wanted claim (`claims.py`, the one-claim index), put the torrent back to
   live, `qbit_reselect`, start it, move the episode to `downloading`
   through `start_search`/`transition`, stamp the resolution; on landing,
   ingest links the file through the claim with `review_state = confirmed`
   and it is encoded or remuxed like any pack file (no live remux).
   `POST …/dismiss`: the `unreadable` tombstone, delete with files, FR-A6's
   daily retry. A pick pending D days is dismissed on its own, and a pack
   deleted from the client is reconciled. No automatic link and no LLM
   suggestion: v1 shows the parser's readings only. The stopped pack holds
   a client slot at no byte cost; a pick goes through `qbit_reselect` (the
   M20.4 start/recheck cool-downs) and never marks `cancelled`, which
   deletes with files.

   **As built (M21 T7, `acquisition/pack_picks.py`).** Only the search's own
   fallback (`_take_batch(pick=True)`, after no single was acceptable) keeps
   a pack; a trip's preferred pass, `_prefer_batch` and a manual choice never
   do. Eligibility is the pure `pick_eligible(reason, permanent)`: a
   permanent refusal whose reason is "k files claim episode n" or "no file
   in the batch is episode n". The **first** such pack in rank order is
   held — every file written to priority 0, still stopped — and if a later
   candidate is started it is tombstoned after all; the others are
   tombstoned as before. If the search raises after a pack is held
   (`QbitUnavailable`, `BatchTaken`, anything), the held pack is deleted
   from the client best-effort before the exception propagates, so the
   rolled-back transaction leaves nothing orphaned there. `open_pick` writes
   `torrent_files` rows for **every** file (not only the videos:
   `qbit_reselect` writes nothing to a listing whose rows do not match it
   one for one), each carrying the parser's unambiguous reading and
   `wanted = false`, and the `pack_picks` row whose `candidates` are the
   video files with `batch.pick_candidates`' reading (two files reading the
   same number both say so). The search then ends with the episode
   `unavailable` and `PACK_PICK_REASON` (`searching → unavailable`, an
   existing edge) instead of FR-A6's six-hourly requeue; the reconciler's
   daily revival still looks once a day, and while a pick is pending no
   second pick is opened for the episode and the episode rests on the same
   sentence.

   **`awaiting_pick`, one rule**: a pending `pack_picks` row on the episode
   while it is `unavailable` or `wanted` (`pack_picks.PICKABLE_STATES`).
   `EpisodeOut.awaiting_pick` (the show page; `EpisodeExtras.awaiting_pick`,
   one `awaiting_ids` query per page) and `PendingOut.awaiting_pick` (`/play`)
   both read it, so the row and the player agree through a revival window.

   **Pick** (`lock_wants`, then the pick, the torrent and the episode re-read
   `FOR UPDATE`). Refused before anything is written, in this order: 409
   `pick_resolved`; 409 `acquisition_paused` / `storage_held` (the demand's
   codes and sentences — a pick is fetching, like `demand()` step 5 and a
   manual release); 409 `pack_not_waiting`; 422 `not_a_candidate`; 409
   `not_wanted` (no live want); 409 `episode_moved_on` (not
   `unavailable`/`wanted`, or another live claim). Then **every other row
   of the pack loses its parser reading** (`episode_id = NULL`), so once the
   pack is live `claim_existing` cannot attach a later episode to a file no
   person confirmed (the readings stay in `candidates` for display); the
   chosen row gets the episode and `wanted = true` (progress and
   `completed_at` cleared); the torrent `qbit_state = 'added'` and
   `wanted_bytes` = that file; the episode `unavailable → wanted → searching
   → downloading` through `transition` (no search is queued); the pick is
   stamped; and `qbit_reselect` writes the selection and starts the pack.
   On landing, `_complete_file` asks `pack_picks.picked_file` and links the
   file with `library.link.link(review_state=confirmed)`, which queues the
   `remux` (never `remux_live`); the queued `match_file` finds it decided.

   **Dismiss** (route or reconciliation): resolution `dismissed`, the torrent
   `unreadable` with its `torrent_files` rows deleted (a tombstone has none),
   `qbit_forget_pack` queued, and the episode, if it still rests on the
   pick's sentence, says `UNREADABLE_BATCH` instead and is left to the daily
   revival. A dismissed pick on a pack another pick already made live
   touches the pack not at all.

### 5.2a Matching rules as built (M5)
- Parser: `anitopy` plus normalisation into `ParsedName` (title, `title_key`,
  episode/range, season, part, version, group, resolution, year, `dubbed`, kind:
  episode|batch|movie|special|nc|unknown). Pinned by
  `tests/fixtures/release_names.txt` (269 names, 100 % on episode+kind and
  title_key).
- **A slash is a title character** (2026-09-14). `rsplit("/", 1)` read
  `[SubsPlease] Fate/Zero - 12 (1080p)` as a show called `Zero` with no release
  group — a title no catalogue entry and no query can match, so the acquisition
  filter rejected every release of *Fate/Zero*, *Fate/strange Fake* and
  *Fate/kaleid liner* and the library sent every file of them to review.
  Nothing in the string says whether a slash is a separator or a name, so
  **the caller says**: `parse(name, *, path: bool = False)`. The ingest scanner
  and the match job pass `path=True` and get the last component and only that
  one (no path component can contain a slash, so the last separator is always
  the one before the filename); a Nyaa title, a corpus line and anything a
  person typed pass `path=False` and are never split. A first version of this
  guessed — "a separator with a non-alphanumeric beside it, in a string that
  looks like a path, with balanced brackets on both halves" — and a guess is
  exactly what a `" / "` inside a tag defeats. One boolean at three call sites
  replaces all of it. **What the flag cannot rescue**: a torrent named
  `[SubsPlease] Fate/Zero - 12` lands on disk as a *directory*
  `[SubsPlease] Fate` holding a file `Zero - 12`, because no filesystem holds
  the slash — so that file goes to review with the title it really has, and the
  place the show's name matters (the acquisition filter, reading the Nyaa
  title) is the place that keeps it.
- **Dubs** (`ParsedName.dubbed`, FR-A3, 2026-09-14): `English Dub`, `Eng Dub`,
  `[Dubbed]`, `(Dub)`, `[DUB]`, `[EN DUB]` — the word standing on its own — or a
  release **group whose name ends in `dub`/`dubs`** (`[KaiDubs]`, which says it
  no other way). `Dual Audio` is deliberately **not** a dub: it carries the
  original track too, so it is an ordinary candidate that happens to be bigger.
  Only a release with nothing but the dub is the one the ranker puts last.
- **Batches (FR-A4).** An episode *range* at the episode position (`01 ~ 12`,
  `01~12`, `01 - 12`, `01-12`, `01〜12`, `01～12`, `E01-E12`, `S01E01-E12`,
  `001-024`) or a batch
  marker anywhere in the name (`BATCH`, `Batch`, `Season Pack`) makes the
  file a `batch`, whatever else the name says — including a first episode
  number, which is all anitopy reports of a range. The `Complete` family
  (`Complete`, `Complete Series`, `S1 Complete`) is read **only when the name
  names no single episode**: on a run it means the whole show, but on one
  numbered file it is what a group shouts on the last episode, the same claim
  as `END`, so `[Group] Show - 12 [COMPLETE]` is episode 12. Both ends of a
  range must be zero-padded (or `E`-prefixed), count up from at least 1, not
  both be plausible years (1950–2099, so `Cowboy Bebop 1998-1999` is an airing
  span) and have nothing but a tag behind them (so `- 01 - 100 Poems` is
  episode 1 with an episode title) — which is what keeps `Ranma 1-2`,
  `1920x1080`, `10-bit`, `01v2`, a scene date and a title ending in a number
  (`Mob Psycho 100 - 07`) out. The last two conditions apply to anitopy's own
  range answers as well, not only to the pattern. A run anitopy cannot read
  (`01〜12`) is also removed from the title, by a pattern built from the two
  numbers the file was found to hold, so *86* and *07-Ghost* keep their names. A
  file that is itself a multi-episode blob goes to review whether it arrived
  through `manual/` or, since FR-A11, out of a pack Arc took deliberately; the
  individual files *inside* a batch directory are ordinary episode names, parse
  as episodes, and are matched by the ordinary rules.
- Candidates: expected-episode prior (Arc-downloaded files; applied as a
  bounded bonus so it can never beat a title that says otherwise; **two
  sources since FR-A11**, and the same weight for both — the hand-off passes
  `expected` in the `match_file` payload, and `library/jobs._expected_episode`
  re-derives it for a suggestion asked days later from the review page, where no
  payload could carry it: a single's from its save path
  (`downloads/<episode id>/`, `reject.episode_id_of`) and a pack member's from
  the `torrent_files` row that names it (`reject.batch_file_of`), since
  `downloads/batch/<info hash>/` is named for the torrent precisely so that no
  id can be read out of it. A row's `episode_id` is the filename parser's
  reading at pick time: a prior, never a link, so a member whose own name says
  another show still goes to review), fuzzy
  search over the local cache, then (M15.5) the **offline catalogue** — up to
  `OFFLINE_HITS` = 12 hits, materialised as `anime` rows — and a live catalogue
  search (AniList → MAL) **only when the offline search returned nothing**.
  Offline first because release groups write in manami's synonym vocabulary:
  "Mushoku Tensei S3" is one of its names and is a string no live search
  matches. The offline pool is wider than the live one (12 vs 5) because its
  ranking leads with exact-name holders and a franchise's earlier seasons all
  list the base title as a synonym, so five hits cut the numbered sequel off.
  The scoring, the threshold and the "below it, review — never auto-link a
  guess" rule are untouched; `origin` is recorded in the reasons, never scored.
- Score weights: title 0.55, episode plausibility 0.20, season/sequel
  agreement 0.15, format 0.05, year 0.05. Non-exact title matches are
  capped at 0.88; an exact `title_key` match scores 1.0. Confidence is the
  best score, reduced to ≤ 0.80 when the runner-up is within 0.05.
  Absolute numbering above the episode count is re-based onto cached
  sequels with a penalty. Auto-link at ≥ `MATCH_AUTO_THRESHOLD` and only when the title is exact or
  its similarity ≥ `MATCH_MIN_TITLE_FOR_AUTO`; the expected-episode bonus
  applies only when the prior's own title similarity ≥ 0.60; an existing
  link is never cleared by a re-run; otherwise
  review with the top candidates and reasons; NC files are ignored; batches
  go to review. Acceptance fixture: 102 labelled cases, precision 100 %,
  recall ≥ 85 % (93.1 % seeded since the numbered-sequel reading below; 90.8 %
  before it on the then 98 cases), review cases carry the answer in the top 3.
- **Numbered sequels** (2026-10-06, FR-L2/FR-A3). A catalogue title ending in a
  bare digit 2–9 (`Mairimashita! Iruma-kun 2`, `Dagashi Kashi 2`) is **season
  N of the title without the digit** — but only when the entry is a numbered
  sequel: `parser.is_numbered_sequel(relations, format)` = a `PREQUEL` relation
  **and** an episodic format (TV, TV_SHORT, ONA, OVA, or none recorded; a
  `… Movie 2` or a `… Parallel Works 2` special stays a name). The string rule is
  `parser.strip_season(title, numbered=True)`: the digit must be its own word,
  the head must hold a letter, the word before it must not own it (`No.`,
  `Movie`, `Vol`, `Part`, …), and it applies last, so `One Punch Man 3 Part 2`
  is season 3, part 2. **Off by default and never applied to a filename**
  (`Mob Psycho 100`, `Steins;Gate 0`, `86`, `Kaiju No. 8` keep their numbers;
  a relation-less row keeps the literal reading, so its `S2` file goes to
  review rather than to a guess). In the matcher, `Candidate.has_numbered_reading`
  makes `score()` weigh the candidate **both ways** — as written (so
  `… Iruma-kun 2 - 05` is still an exact title) and as `as_numbered()` (keys
  without the digit, `candidate_season` = N) — and keep the better, with the
  reason `title number read as season N`. A match through the second reading
  therefore scores exactly what a `… Season 2` title scores for the same
  file; threshold, title bar and ambiguity cap are unchanged. The cold path
  (search summaries, no relations) never takes the reading.
- **Season marks that disagree** (2026-10-06, FR-L2/FR-A4/FR-L4). `parse()`
  collects every season mark a name carries — each `SxxEyy`, every value
  anitopy returned in `anime_season` (it reads `2nd Season` out of a
  parenthetical the title never sees), and every marker
  `_season_from_title` stripped (`SeasonMark.marks`) — and when they hold two
  or more distinct values sets `ParsedName.conflicting_seasons` (in that
  order, deduplicated; `season_conflict` is its truth value, `as_dict` stores
  it as a list) and **`season=None`**. The episode number is untouched.
  `parser.season_conflict_reason` is the one sentence, `"names two seasons
  (4 and 2)"`. Nyaa's `acceptable` rejects such a release with it right after
  the kind check (before the absolute reading, which reads a null season as
  "names none", and before the season check), and `_acceptable_batch` does
  the same first; the manual release list (FR-A13) therefore shows it as not
  acceptable with that reason. A pack's member file with such a name maps to no
  episode (`batch._member_number`), for the same reason. `jobs.match_file` sends a conflicting file to
  review with the same sentence after gathering candidates, whatever the
  confidence or the prior; `season_agreement` scores it as the best of its
  claimed seasons, so the shortlist leads with an entry one of its marks names
  rather than with the unnumbered first season. The numbered-sequel reading is
  catalogue-side only and never enters `parse()`, so it cannot conflict there;
  in Nyaa an explicit mark already outranks it (`release_season`).
- **The prior needs the season too** (2026-10-06, VARYG `…Iruma.kun.S04E11…`
  linked to *Mairimashita! Iruma-kun 2* ep 11). `matcher.entry_season` is the
  entry's own season (its titles' mark under the numbered-sequel reading where
  it has one, else 1 — what `nyaa.anime_season` gives the downloader). In
  `_score` the prior is not believed for a reading whose season the file's
  explicit mark contradicts (reason "…, but the file names season N"); and
  `jobs.match_file`, after the season-conflict check, loads the expected row
  and sends a file for which `prior_season_mismatch` answers to review with
  "file names season N, the download expected season M", whatever the
  confidence, candidates kept. A file with no mark, or the entry's own, is
  unchanged. Pack members already refuse another season in
  `batch._member_number` and do not read the prior there.
- **A prequel is not a rival of its own sequel's absolute reading**
  (2026-10-08, FR-L4; `[SubsPlease] Kikansha no Mahou wa Tokubetsu desu - 13`
  fetched for the *2nd Season* ep 1 went to review at 0.942 vs the prequel's
  ep 13 at 0.895). Two pieces, both in `matcher.py`:
  (1) `prequel_map(pool)` = `{later id: {earlier id: count | None}}` over the
  one-hop `PREQUEL`/`SEQUEL` edges inside the pool (either end of the edge),
  `count` being the earlier entry's `episodes` only when it is `FINISHED`.
  `rank(…, prequels=)` passes it to `confidence_of`, where a runner-up within
  `AMBIGUITY_MARGIN` is skipped rather than capping when
  `same_number_in_chain(best, other)`: `other` is `best`'s direct prequel,
  non-absolute, with a larger number, and either its count is known, the
  number is past it and `best`'s episode is exactly the remainder, or its count
  is unknown and `best` is a believed prior. Any other show in the margin
  still caps. (2) `match()` computes `prior_offset(session, prior row)` —
  `nyaa.absolute_offset` with a cache resolver, the very arithmetic that
  accepted the download (finished, counted chain, multi-hop) — and
  `corroborated_prior(parsed, prior, episode, offset)` re-scores the prior
  with the file's season set to `entry_season(prior)` (as `offset_candidates`
  does) when the file names no season, no conflict, no fraction, kind
  episode/unknown, and `parsed.episode == episode + offset`; the result is
  `absolute=True` with the reason `absolute numbering agrees with the
  download` and wins the `(anime, episode)` dedupe. It is `None` (the prior
  scores as before) for anything else, including a title the prior gate does
  not believe. No prior and no agreement: unchanged — the Kikansha file with no
  prior still goes to review (prequel ep 13 first, the offset in the margin).
  Acceptance unchanged (seeded 95/102 auto, cold 83/102, precision 100 %).
  Same day: `_score` sets `Scored.beyond_count` (reason `episode N is past the
  finished show's M`) when a non-movie episode number exceeds the `episodes` of
  a `FINISHED` candidate, and `confidence_of` caps such a *best* candidate at
  `AMBIGUOUS_CEILING` — kept in the shortlist, never auto-linked. An airing
  show keeps the one-past stale-cache allowance.
- `library.link.link()` is the single place a file is attached to an
  episode (auto-link and review confirm); it sets `matched` without
  downgrading `preparing`/`ready`. M7 enqueues the transcode right after it.
- Ingest: `library_scan` every `LIBRARY_SCAN_INTERVAL_SECONDS` and at worker
  start walks `DATA_DIR/downloads` and `DATA_DIR/manual`, skips partials
  (`.part`, `.!qB`), hidden files, and files modified within
  `LIBRARY_SETTLE_SECONDS`; new files get a `media_files` row with the parse
  and (when `ffprobe` exists) probe summary, then a `match_file` job.
  **It also skips every file a tracked torrent is still downloading**
  (owner incident 2026-10-06; `ingest.in_flight` → `InFlight.holds`), decided
  from the rows, never the file (qBittorrent creates a selected file at full
  size, sparse, at start; a torrent stalled at 0 % never touches its mtime, so
  the settle window passed it). Fenced: `<downloads>/<episode_id>/` of every
  `single` with `completed_at` null, progress < `COMPLETE_PROGRESS` and a
  live `qbit_state` (not a decided state or `missing`); and
  `<downloads>/batch/<hash>/` of **every** batch except the files whose
  `torrent_files` row has `completed_at` or progress ≥ `COMPLETE_PROGRESS`.
  Those files land through the poll's hand-off (`_complete` /
  `_complete_file`, which call `ingest_file` directly, with the prior).
  `ingest.prune_unfinished` deletes the `media_files` rows (and so their
  `llm_suggestion`) that are `pending`, have no `episode_id` and lie under
  the fence; the scan runs it each pass (`ScanResult.pruned`,
  `skipped_unfinished`), and `python -m arc.cli prune-unfinished-media
  [--dry-run]` runs it once by hand. Queued `match_file` /
  `llm_suggest_match` jobs for a deleted row no-op.
  Relative `DATA_DIR` is made absolute by `make`/`scripts/dev.sh` before the
  processes start from `server/`.

### 5.2b Match suggestions as built (M13, FR-L5)
- **The chain, not a model.** `llm_suggest_match` calls the same M12 provider
  chain (§5.6) through its general layer: `base.JsonModel.complete(system,
  user, schema, name) -> JsonResult` is "any JSON schema in, a parsed object
  out"; `RecsModel.recommend` is now a one-line adapter over it
  (`base.recommend_via`), so the rotation, the daily-quota cooldowns, the
  20 s timeouts, the single retry and the refusal handling are shared rather
  than reimplemented. `factory.build_model` (alias `build_recs_model`) returns
  the chain. **One per process, on both sides.** The API keeps its instance on
  `app.state.recs_model` and the lifespan closes it; the worker holds a
  module-level one (`factory.shared_model`, closed by `close_shared_model()`
  in the worker's shutdown beside the Nyaa client) because a handler has no
  `app.state` to hang it off. It has to be shared rather than built per job:
  the chain is where the daily-quota cooldowns live, and a queue of thirty
  review files would otherwise rediscover a spent Gemini model thirty times.
  The two processes learn cooldowns separately, which costs at most one wasted
  request each. `factory.model_for` remains for one-off callers (a script, an
  eval) that ask once and close.
- **The prompt** (`services/library/suggest.py`, pure): the parse (filename,
  title, episode, season, group, resolution, kind), the expected-episode prior
  when Arc downloaded the file — derived from the save path
  (`downloads/<episode id>/`), not from a job payload, so an ask days later
  still has it — and ≤ 8 numbered candidates taken from the stored
  `match_candidates` and resolved to `anime` rows (both titles, format,
  episode count, season/year, the matcher's score and reasons). Candidates
  carry `anime_id=` on their own line because that is the currency the answer
  is given in.
- **The schema**: `{anime_id: integer|null, episode_number: integer|null,
  reason: string, confidence: high|medium|low}`, `additionalProperties:
  false`, every field required. Nullables are `anyOf: [{type: …}, {type:
  "null"}]` — the structured-output subset has no `nullable`. A null
  `anime_id` is a real answer ("none of these"), which is what a reviewer
  needs before reaching for the search box.
- **Validation** (`suggest.validate`): an `anime_id` not among the candidates
  becomes null — the model chooses from the shortlist, it does not extend it;
  an `episode_number` below 1, or above the chosen show's episode count where
  the catalogue knows it, becomes null; the reason is trimmed and cut to 300
  characters; an unrecognised confidence becomes `low`. Only a payload that is
  not an object is rejected outright.
- **The job**: payload `{media_file_id, force?}`, dedupe key per file,
  priority 150 (behind everything — every job ahead of it has somebody waiting
  for an episode). Enqueued from `_review()` inside `match_file`, so every one
  of the paths into the queue asks and no other path does, and only when
  `LLM_MATCH_SUGGESTIONS` is on, a provider is configured, **and there is a
  shortlist**: a batch file and a "no good candidates" item reach the queue
  with nothing to choose between, so the question has no meaning and only a
  person can ask by hand. Idempotent: it skips a row that is gone or no longer
  `pending`, and one that already has a suggestion unless the payload says
  `force`. Since the dedupe key is the file rather than the file and the flag,
  `enqueue_suggestion(force=True)` writes `force` into a job already **pending**
  for that file (a running one is left alone — it has read its payload and is
  producing a fresh answer), or the person's "ask again" would be swallowed by
  the automatic ask.
- **Failures are stored, and never destroy an answer.** `RecsUnavailable` is
  raised so the queue's retry/backoff handles it. A refusal, an unusable
  answer, an empty shortlist and an unconfigured chain are *stored*: on a row
  with no answer as `llm_suggestion = {error, model, created_at}`, and on a row
  that already has one as `last_error` **beside** the answer, which stands.
  `force` has to be safe to press, and a re-ask that traded a usable
  suggestion for "the model declined" would make it a gamble. A later success
  replaces the whole blob, dropping `last_error` with it — it is a note about
  an attempt, not about the file. `SuggestionOut` therefore never sets both:
  a row with an answer renders as the answer with `error: null`.
- **It never links.** There is no call to `link()` in the handler and there
  must never be one (FR-L5). The only write is `media_files.llm_suggestion =
  {anime_id, episode_number, reason, confidence, model, provider, created_at}`,
  a column the review API renders and nothing else reads. Confirming behaves
  identically whether or not a suggestion exists.

### 5.3 Transcode
Since M20 this is the **burn-in fallback** (FR-P7): a copyable source is
remuxed instead (§5.3c), and a download somebody is watching is remuxed as
it arrives (§5.3d).

1. `transcode` (priority = how soon a user will reach it): choose subtitle
   track (configured language, prefer ASS over SRT), choose audio track
   (Japanese default). Run
   `ffmpeg -i src -map v:0 -map a:<idx> -vf subtitles=src:si=<sub idx>
   -c:v libx264 -preset fast -crf 19 -tune animation -c:a aac -b:a 160k
   -f hls -hls_segment_type fmp4 -hls_time 6 -hls_playlist_type vod …`
   into `/data/renditions/<episode id>/`. Parse ffmpeg progress for %.
2. Success → `renditions` row, episode `ready`. Failure → `failed` with
   stderr tail; up to 2 automatic retries, then manual.
3. Fonts: ship a fonts volume; extract attached fonts from MKV
   (`-dump_attachment`) before rendering so ASS styling renders correctly.

### 5.3a Transcode as built (M7)
**Since M20 this is the fallback path** (FR-P7): `link()` queues a `remux`
(§5.3c), and the transcode runs only when the remux hands a source over that
cannot be copied, when the startup sweep finds an episode whose last prepare
job was a transcode, or when an admin asks (`?mode=transcode`, or `force`
without a mode). Everything below describes the encode itself, unchanged.
- Trigger (before M20): `link()` landing an episode in `matched` enqueued `transcode`
  (dedupe `transcode:<id>`, priority 10 × distance to the nearest wanting
  user's progress, capped 500, default 100); a worker-start sweep queues
  any `matched` episode without a rendition and re-queues `failed` ones
  with attempts left.
- Plan (pure, `media/plan.py`): video = first non-attached-picture stream;
  audio = first stream matching `audio_lang` (default ja), else the first
  stream that is **not** English with the container's default preferred (an
  untagged track counts as not English), else the container's default, else
  the first stream — the last three all note which rule fired
  (owner, 2026-09-18);
  subtitle = text tracks only (ass/ssa/srt/webvtt/mov_text), prefer
  `sub_lang` (en), ASS over SRT, non-forced, "full/dialogue" over
  "signs/songs"; bitmap subs → prepared without subtitles and flagged.
- Run: attachments dumped to a temp `fonts/` dir, chosen subtitle track
  extracted to a temp file, then one ffmpeg pass with
  `subtitles=<tmp>:fontsdir=<tmp>/fonts` (no filter-path escaping of the
  release name), `libx264 fast crf 19 -tune animation yuv420p high@4.1`,
  AAC 160k
  stereo, keyframes forced every `HLS_SEGMENT_SECONDS` (6), fMP4 HLS VOD
  with independent segments → `DATA_DIR/renditions/<id>/{index.m3u8,
  init.mp4, seg_%05d.m4s}`. Playlist URIs are bare filenames (no rewrite
  needed for streaming). Progress from `-progress pipe:1` and the last 40
  stderr lines are written into the job payload; the `renditions` row is
  created only after the playlist validates with ffprobe. Source kept.
- Two encodes per worker process (`MAX_TRANSCODES`), and the claim loop
  enforces it *before* the claim: while this process already runs that many
  transcodes it asks for anything but a transcode, so a queued encode stays
  `pending` instead of taking a concurrency slot and parking on the semaphore
  (§2 "Per-process caps"; the incident is in the decision log for
  2026-09-18). The semaphore is unchanged and still the guard for a second
  worker process on the host and for the cap being lowered under a claim
  already made. The handler heartbeats
  `locked_at` every 60 s and `WORKER_STALE_AFTER` is 7200 s so a long
  encode is never requeued under itself, and the handler also heartbeats
  while waiting for a slot. A transaction-level advisory lock keyed on the
  episode makes a second claim of the same transcode a no-op, and the
  encode writes into a per-job temp dir renamed into place on success, so
  two claims can never share an output directory. Partial output is removed
  on any failure or cancellation. Idempotent: a valid rendition + row
  short-circuits the job. `ready → preparing` is taken by `force` and by
  the handler's self-heal when a row exists but its directory no longer
  validates. Plan notes (bitmap-only subs, no subtitle in the preferred
  language) are surfaced as `rendition.notes`. Home and detail routes
  populate the same episode fields (progress, failure, release, rendition)
  from one batched lookup; the latest transcode job per episode is found
  via a partial expression index on `jobs (payload->>'episode_id') WHERE
  type = 'transcode'` (`ix_jobs_transcode_episode`, migration 2 — the
  squashed initial revision plus a straight chain from here on; widened to
  `type IN ('transcode','remux')` as `ix_jobs_prepare_episode` in M20, so the
  newest job of either type is the one an episode row reads).
- Local dev needs an ffmpeg with libass; Homebrew's `ffmpeg` lacks it, so
  `ffmpeg-full` (keg-only) is used via `FFMPEG_BIN`/`FFPROBE_BIN`. The
  Docker image's Debian ffmpeg has libass. The runner fails fast with a
  named error when libass is missing.

**Encoder settings and the CPU trade-off (M15).** `TRANSCODE_PRESET` (fast),
`TRANSCODE_CRF` (19), `TRANSCODE_TUNE` (animation, empty for none) and the
optional `TRANSCODE_MAXRATE_KBPS`/`TRANSCODE_BUFSIZE_KBPS` are settings, not
constants: `Settings` → `media/jobs.encode_options` → `plan.EncodeOptions` →
`plan.encode_args`. `-tune` is passed only when set (an empty `-tune` is an
unknown tune, and ffmpeg exits on it); the VBV pair is passed only when a
maxrate is set, and a maxrate with no bufsize gets twice the maxrate.
`-profile:v high -level 4.1 -pix_fmt yuv420p` are unconditional.

The cost is CPU, as a multiple of real time on the 2-vCPU production budget
for a 1080p episode: `veryfast` ≈ 1×, `fast` ≈ 1.5–2×, `medium` ≈ 2.5–3×.
Measured locally on a 60 s excerpt (M1, `-threads 2`, subtitles burned in),
`fast` + `-tune animation` cost 2.6× the CPU of `veryfast`/CRF 20 for 3% more
bitrate, so budget nearer the top of the `fast` range: a 24-minute episode
moves from roughly 25 to roughly 60 minutes, well inside the three-hour
`TRANSCODE_TIMEOUT_SECONDS`. Episodes are prepared ahead of being watched
(acquisition fetches the next N unwatched), so the preset is a queue-depth
question, not a playback one; a host that cannot keep up sets `veryfast` back.

**The burn-in path is not what made playback look soft.** Nothing in the graph
scales: Arc serves one rendition at the source's own resolution, the only
filter is `ass=`/`subtitles=`, and the dev source is already 8-bit `yuv420p`,
so swscale is never asked to resample or convert. There is therefore no
`-sws_flags`: the flag would describe a resize that does not happen. The ASS
scripts Arc sees declare `PlayResX/Y` of 640×360 against a 1920×1080 picture,
but libass rasterises glyphs at the final frame size rather than upscaling a
360p render, so the typesetting is not the softness either. The softness was
`veryfast`, which gives up most of x264's analysis and shows it on flat cels
and gradients.

### 5.3b The small offline copy (M19 T1, FR-P6)
One MP4 per episode at `DATA_DIR/offline/<episode_id>.mp4`, made on request
from a `ready` episode's source, for a device to keep instead of the full-size
`episode.mp4`. Height, codec and CRF are `OFFLINE_HEIGHT` / `OFFLINE_CODEC` /
`OFFLINE_CRF` (§9): 720p H.264 CRF 26 until 2026-10-28 (the shipped
defaults), **1080p HEVC CRF 28** on production since (owner: 720p was too soft
on the iPad). Measured on SubsPlease 1080p sources (8 Mbit/s): 227 MB per
24-minute episode the first way, ≈254 MB the second, for 3.8× the encode
time. Modules: `media/plan.py`
(`OfflineOptions`, `offline_encode_args`, pure), `media/copies.py` (handler-free:
the state rule, `request_copy`, `may_fetch_copy`, `encoding_episode_ids`, the
codec strings — what the API and retention import), `media/offline.py` (the
`offline_encode` handler). `copies.made_otherwise(copy, options,
source_height=)` is what `trips/remake.py` asks (§5.4e): the row's recorded
codec, CRF and audio bitrate against `OFFLINE_*`, and its height like with
like — taller than the cap, or shorter than `min(cap, rendition height)`
when the source's height is known; never `settings_key`, whose languages
drift for an episode with no rendition.
- **Codec strings.** `copies.codec_string(codec, height)` gives the RFC 6381
  string a device passes to `canPlayType` (`OfflineOut.codecs`): H.264 High
  `avc1.640028` (level 4.0) up to 1080 lines, `avc1.640033` (5.1) above — the
  level `offline_encode_args` writes with `-level`; HEVC Main
  `hvc1.1.6.L93.B0` (3.1) up to 720, `L120` (4.0) up to 1080, `L153` (5.1)
  above. A made copy is described by its own row's codec and height, one not
  made yet by the host's `OFFLINE_CODEC` / `OFFLINE_HEIGHT`; no height reads
  as the lowest tier.
- **Args.** The rendition's own `build_plan` (same video, audio and subtitle
  tracks, FR-P2), the same `extract_fonts`/`extract_subtitle` into the staging
  directory's `_work/`, then one pass: `-vf "scale=-2:'min(OFFLINE_HEIGHT,ih)'
  :flags=bicubic,ass=_work/sub.ass:fontsdir=_work/fonts"` — **scale first,
  then burn**, so libass draws the glyphs at the copy's own height rather than
  having the source's text scaled down; `min(…,ih)` never upscales. H.264:
  `libx264 -preset $OFFLINE_PRESET -crf $OFFLINE_CRF -tune animation
  -profile:v high -level 4.0 -pix_fmt yuv420p` (`-level 5.1` when `min(cap, source height)` is above 1080); HEVC: `libx265 … -tag:v hvc1 -profile:v main -pix_fmt
  yuv420p` (Safari refuses `hev1`). Common: `-c:a aac -b:a
  $OFFLINE_AUDIO_BITRATE -ac 2 -sn -dn -map_chapters -1 -map_metadata -1
  -movflags +faststart -progress pipe:1`, output `offline.mp4` (relative; the
  staging directory is the working directory).
- **Job.** `offline_encode`, payload `{episode_id, why: "request"|"trip"}`,
  dedupe `offline_encode:<id>`, priority 520 (request) / 600 + 10 × position
  (trip, M19 T3). A transaction-level advisory lock on `('offline_encode',
  episode_id)` (`jobs.episode_lock(key=OFFLINE_LOCK_KEY)`) — a copy and a
  rendition of one episode may run side by side, never two copies.
  Idempotent: a `ready` row whose file matches its size and ETag writes
  `done` and returns. A `request` copy of an episode that is no longer `ready`
  is abandoned (row deleted, job done) before anything runs. The row is
  created with `INSERT … ON CONFLICT DO NOTHING` + re-read here and in
  `request_copy`, so concurrent creators share it. Otherwise: row →
  `preparing` (codec, height, CRF, audio bitrate, settings_key, media_file_id
  recorded — the subtitle/audio languages are the **rendition's own recorded
  ones** when it has them, else the current rules, so the copy matches what is
  streamed) and committed; encode into
  `offline/<id>.tmp-<job id>/` under the shared `transcode_semaphore` with the
  transcode's own `_Reporter` writing progress and heartbeats into the job
  payload and `_keep_lock_warm` beating while it waits; validate (one video
  stream of the expected codec, `hvc1`-tagged for HEVC, height ≤
  `OFFLINE_HEIGHT`, one audio stream when the plan has one, duration no more
  than 2 s **short** of `plan.chosen_duration` — the chosen video/audio
  streams' own lengths (`duration` or Matroska's `DURATION` tag), the
  container's only when neither states one, because the container is as long
  as its longest stream and that is often an unchosen dub — and `moov` before
  `mdat` read from the top-level box headers). A source with **no** duration
  (`chosen_duration` None — a real source always has the container's) is
  refused as `the source reports no duration` (`NO_SOURCE_DURATION`), by
  `probe_problem` and, before any encode is spent, by `encode_copy` — for a
  `request` ("Keep offline") copy too, which is never redone (2026-10-29:
  a half-downloaded pack member reported none, the check was skipped, and a
  9.9 MB copy went to the iPad); then, for a `request`, the
  episode row is re-read `FOR UPDATE` (the lock `request_copy` and
  `delete_episode_files` take) and the copy is dropped if the episode left
  `ready` meanwhile; `os.replace` onto `offline/<id>.mp4`; the **staged** file
  was hashed just before, after the encode and before the episode's row lock,
  inside the `try` that fails the copy on error and with `_keep_lock_warm`
  beating (`offline._hash_staged`: `copies.file_sha256` in a worker thread,
  SHA-256 in 1 MiB reads, about a second for 260 MB; owner 2026-10-30;
  `os.replace` keeps those bytes); row → `ready` with size, ETag,
  sha256 and ready_at — so every copy made since has its hash before it is
  offered, and the device checks its bytes against it before it confirms
  (§5.4e Delivery). The staging directory is removed on every exit. A
  transient failure commits `failed` + the head and tail of ffmpeg's stderr and
  re-raises for the runner's backoff; a **deterministic** one — a source that
  is gone, a source with no video stream, an ffmpeg without libass, a finished
  encode that fails validation (`CopyRefused`) — is committed `failed` and the
  job ends without a retry, since another full encode would fail the same way.
  **A broken source is redone once** (owner, 2026-10-29): the source gone
  (`SOURCE_GONE_MESSAGE`), ffprobe returning nothing (`plan.SourceUnreadable`,
  a `PlanError`), no source duration, or a copy short of its source
  (`probe_problem` returns a `CopyProblem(message, source=True)`; raised as
  `BrokenSource`, a `CopyRefused`). Each is recorded in the copy's `error`
  behind `BROKEN_SOURCE_PREFIX` ("the source file is broken: "), the gone
  source under its own sentence, so `failed_on_broken_source(error)` can tell
  them apart later. After `_fail` commits, `_redo_once` calls
  `trips.redo.redo_after_broken_source(…, exclude_job_id=<this job>)` and
  commits: it acts only when an **active** trip whose user has not watched the
  episode has a `pending` row on it, the copy's `redone_at` is null and the
  episode is not `ready`, and then is `redo_copies(…, automatic=True)` for
  that episode under that trip (§5.4e Redo), logging `offline copy redone
  after a broken source`. A redo that raises (the torrent client unreachable)
  is rolled back and re-raised, so the runner retries the job; the retry finds
  the `failed` row with a broken-source error and no `redone_at` and goes
  straight to `_redo_once` instead of encoding the broken file again. Wrong
  codec, height, audio or faststart, and every encoder failure (non-zero
  exit, timeout), never redo.
  A `queued`/`preparing` row with no live job behind it (attempts used up,
  row gone) reads `failed` to clients and is re-queued by the next request.
  `settings_key` is recorded only: a settings change re-makes nothing by
  itself; an admin's `remake-copies` re-makes a trip's stale copies (§5.4,
  2026-10-28). The episode's own
  state never changes. `on_copy_ready(ctx, episode, copy, why=…)` is the single
  hook a successful copy calls (after its commit) — where M19 T3 hangs a
  trip-only episode's source deletion.
- **Shared cap.** `transcode` and `offline_encode` count against one
  `MAX_TRANSCODES` in the claim loop (§2) and take the same semaphore, and every
  copy sorts behind every transcode; a running copy is not pre-empted — so on
  a busy host a copy can wait behind all of normal preparation.
- **Bounded requests.** A request that would start a *new* encode is refused
  with 409 `storage_held` while `is_storage_held` (FR-T6) and with 429
  `copy_queue_full` when the requester has 10 live `why=request` jobs
  (counted by the `user_id` in the payload) or the host has 30. Trip copies are
  outside both counts (their trip caps them). An available copy, or one already
  on its way, is answered whatever the counts.
- **Start-up housekeeping.** After orphaned jobs are reclaimed, the worker
  runs `offline.sweep_offline_leftovers`: `<id>.tmp-*` staging directories with
  no live job and `<id>.mp4` files with no `offline_copies` row are removed
  (names Arc did not write are left; links are unlinked, never followed).
- **Measured** (2026-10-05, Apple-silicon dev Mac, ffmpeg-full, `fast`, 120 s
  excerpts from 5:00, subtitles burned in): SubsPlease *Rakudai Kenja* 01 —
  8.28 MB → **99 MB per 24 min**, 22.8 s wall (≈5× real time); ToonsHub
  *Re:Zero* S4E02 dual audio (Japanese chosen, English full subs) — 7.64 MB →
  **92 MB per 24 min**, 14.3 s; the same *Rakudai* excerpt in HEVC — 6.67 MB →
  **80 MB per 24 min**, 29.7 s, level 3.1 (`hvc1.1.6.L93.B0`). Both ASS scripts
  declare PlayRes 640×360; on the 1280×720 frame the dialogue sat bottom-centre
  at its intended proportion, in the release's own fonts.

### 5.3c Remux as built (M20)

**The job (T2).** `remux` (`media/remux.py`, `@register(REMUX)`) is how a
matched episode is prepared since M20 (FR-P1): `link()` and the trip promotion
in `wants._promote` queue it (`enqueue_remux`: dedupe `remux:<id>`, priority =
`transcode_priority`, `max_attempts` 2). Payload `{episode_id, force?}`; it
adds `stage` (`probe` → `remux` → `done`, or `fallback`), `progress`,
`error_tail`, `notes`, `audio` (`copy` | `aac`), and on a hand-over
`fallback_reason` and `transcode_job_id`. Flow:

1. Advisory lock `('remux', episode_id)` (`episode_lock(key=lock_key(REMUX))`)
   before anything is read; a claim that cannot take it writes
   `stage=deferred` and returns. Deliberately not the transcode's key: the
   fallback queues a transcode while this lock is held. The two prepare jobs
   are kept apart instead by `jobs.running_prepare_job`: a remux finding a
   `running` transcode of the episode **steps aside** (`stage=deferred`,
   `transcode_job_id`; `latest_transcode_jobs` skips `deferred` rows, so the
   episode keeps showing the encode's progress), and a transcode finding a
   `running` remux whose stage is not `fallback`/`deferred`/`done` **defers**
   (`PrepareDeferred`, the runner's backoff — the encode was asked for, so it
   runs after). Stale staging directories are removed only when their job is
   not `running` (`jobs.discard_stale_staging`), so neither can delete the
   other's work in progress.
2. Idempotent short-circuit (without `force`): a rendition row plus a
   directory that validates → `stage=done`, no ffmpeg.
3. Probe the source and build the plan (`build_plan`, same language rules).
   `copyable()` false → `enqueue_transcode` (deduped), `stage=fallback` with
   the reason, job done; the episode is not moved (the transcode moves it to
   `preparing`). When the queued transcode is `pending`, `fallback_reason` is
   copied onto it — so `EpisodeOut.prepare_note` can say why it is a full
   encode — and so is `force`, which a dedupe hit on a non-force row would
   otherwise lose.
4. Otherwise `→ preparing` (on `force` the old row and directory go now),
   `mkdir renditions/<id>.tmp-<job>/_work` (ffmpeg creates neither), run
   `remux_args(plan, RemuxOptions(HLS_SEGMENT_SECONDS, REMUX_AUDIO_BITRATE,
   audio_copy), live=False)` with `REMUX_TIMEOUT_SECONDS` (600) and the
   transcode's `_Reporter` for progress/heartbeat. No semaphore: the loop's
   `MAX_REMUXES` group (§2) is the cap.
5. `_work/sub.ass|srt` → `ass_to_cues`/`srt_to_cues` → `subs.vtt` (whole
   track) when any dialogue is left; `_work/` removed. Validation: the
   transcode's `validate_output` (which reads `video.m3u8` when present) plus
   an ffprobe of `video.m3u8` that must show `h264` and, when the plan has
   audio, `aac`.
6. Sidecar `remux.json` (`names.RemuxInfo`): `mpegts` = round(90000 × the
   video stream's `start_time` from that same ffprobe of `video.m3u8` — the
   HLS demuxer opens `init.mp4` + `seg_00000.m4s`, so this is the first
   frame's PTS, read **once per rendition** at remux time and never on a
   request), `bandwidth` = the peak segment bitrate, `codecs` (RFC 6381 from
   the source's profile/level: `avc1.640028`, and `mp4a.40.2` — or the
   source's HE-AAC object type when audio is copied), `subtitle_name`
   ("English"). Written inside the staging directory, so it is published with
   the rest or not at all.
7. `_publish` (rename into place), `renditions` row with `kind='remux'`,
   `text_subtitles`, `playlist_path=…/video.m3u8`, `subtitle_lang` (null when
   no dialogue survived), `audio_lang`; episode `ready`; `stage=done`.
8. Any failure: `failed` + stderr tail committed before the raise, staging
   removed, the runner's backoff, two attempts. A failure before `preparing`
   (no source, unprobeable) passes through `preparing` so `failed` is legal —
   except on a `ready` episode whose rendition still validates (a forced
   remux whose source is gone): the failure goes on the job only and the
   episode stays `ready`.

On a 1080p SubsPlease episode ffmpeg takes well under a second per two
minutes of video on the dev machine (the slow test, `test_remux_slow.py`).
`latest_transcode_jobs` (alias `latest_prepare_jobs`) returns the newest job
of either type, so the show page, the startup sweep, failures and the trip
release read a remux exactly as they read a transcode. The startup sweep
(`sweep_transcodes`) queues a remux for a `matched`/`preparing`/`failed`
episode with no rendition whose last prepare job was a remux or that has
none, and a transcode where the last one was a transcode. Retention's
in-flight guard (`copies.encoding_episode_ids`) counts `remux` and
`transcode` as well as `offline_encode` before deleting a source
(`SOURCE_READER_TYPES`); the copy-only deleters ask about `offline_encode`
alone (`COPY_WRITER_TYPES`). Admin: `POST /api/episodes/{id}/transcode?mode=
remux|transcode` (no mode: `transcode` with `force`, else `remux`).

**Helpers (T1).** Pure functions, no I/O, fully unit-tested
(`server/tests/media/`):

- `media/plan.py` — `copyable(payload, plan) -> Copyability(video, audio_copy,
  reason)` decides from the ffprobe JSON whether the plan's chosen video can be
  copied. Copyable video is `h264`, `pix_fmt` `yuv420p`/`yuvj420p`, profile
  Constrained Baseline / Main / High, level ≤ 51, ≤ 1920×1088, progressive
  `field_order` (or absent/`unknown`). Otherwise `video=False` with a reason:
  `10-bit`, `HEVC`, `4:4:4`, `above 1080p`, `interlaced`, or a generic one
  naming the codec, pixel format, profile or level. Audio that is AAC LC or
  HE-AAC(v2) is copied; anything else becomes `-c:a aac -b:a <bitrate> -ac 2`.
  `remux_args(plan, RemuxOptions, *, live)` builds the ffmpeg vector in the
  style of `encode_args` (no binary, `-nostdin -hide_banner -y`, `-progress
  pipe:1 -nostats`): exactly one `-c:v copy`, never a `-vf`, fMP4 HLS
  (`-hls_time 6`, `independent_segments+temp_file`, `init.mp4`,
  `seg_%05d.m4s`) into `video.m3u8` as `vod`, or `event` with
  `-f matroska -i pipe:0` when `live`; a chosen text subtitle track is a
  second output (`-c:s copy -f ass|srt _work/sub.ass|srt`; non-SRT text
  codecs are converted to SRT). ffmpeg does not create `_work/`, so the
  remux job must `mkdir` it before running (without it ffmpeg exits 254).
- `media/subtitles.py` — `ass_to_cues` / `srt_to_cues` → `Cue(start_s, end_s,
  text, line)`; `cues_to_vtt`; `vtt_segment(cues, start, end, mpegts)` with
  header `X-TIMESTAMP-MAP=MPEGTS:<mpegts>,LOCAL:00:00:00.000`, a cue only in
  the segment it starts in; `segment_bounds(video.m3u8)` from the `#EXTINF`
  sums; `subtitles_playlist(bounds, ended, target_duration=20)` (`sub_NNNNN.vtt`,
  VOD + ENDLIST when ended, EVENT otherwise; the target duration is fixed by
  the caller, never derived, since an EVENT playlist may not change it); `master_playlist(...)` with one
  `EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",DEFAULT=YES,AUTOSELECT=YES,
  URI="subs.m3u8"` and a `STREAM-INF` naming `video.m3u8`. ASS rules: fields
  from the `[Events]` `Format:` line; `Comment:` skipped; an event is dropped
  when its style matches, as a whole word after `_`/`-` become spaces,
  `sign|signs|song|songs|op|ed|kara|karaoke|kfx|ts|title`, or its override
  blocks hold `\pos(`, `\move(`, `\k`/`\K`/`\kf`/`\ko` or a `\p1`+ drawing;
  `{…}` blocks are stripped, `\i1`/`\i0` and an italic style become
  `<i>…</i>` (balanced per line); `\N`/`\n` are line breaks, `\h` a
  no-break space; `& < >` escaped; `\an7-9` (or a style with Alignment 7–9)
  becomes `line:5%`; exact duplicates removed, sorted by start. SRT: HTML
  stripped except `<i>`, entities decoded then re-escaped, `{\an8}` honoured.
  `vtt_to_cues` (added in T2) reads `cues_to_vtt`'s own output back, for the
  media route that cuts `subs.vtt` into segments.

### 5.3d Progressive remux (M20 T6, FR-P8)

Playing an episode while its single downloads. Modules: `media/live.py` (the
handler, the reader, adoption, the sweep), `media/live_serve.py`
(handler-free: what the router and `/play` read), `library/prematch.py` (the
gate), `acquisition/qbit.py` (sequential download, piece states).

- **Sequential download.** `search_release` and T9's `_refetch` add every
  streaming single (`needs_rendition`) with `sequentialDownload=true&
  firstLastPiecePrio=true` (`QbitClient.add(..., sequential=True)`); a
  trip-only one is added as before and sent to the back. A demand on a
  downloading single queues `qbit_sequential` (payload `{episode_id}`, dedupe
  `qbit_sequential:<id>`, priority 60): `ensure_sequential` reads `seq_dl` /
  `f_l_piece_prio` from `torrents/info` and calls
  `toggleSequentialDownload` / `toggleFirstLastPiecePrio` only for a flag that
  is false (both are toggles), then `topPrio`. Trip-only and batch-backed
  episodes are left alone.
- **Who queues it.** `demand()` on a `downloading` episode with a live single
  queues `qbit_sequential` and `remux_live` **without asking the matcher or
  the catalogue** (it runs under the want lock, in a request; the job gates).
  It answers from the newest `remux_live` created since the torrent was
  added: `refused` → `live: false` with "This episode will play when its
  download finishes." and nothing re-queued; `running`, or done
  `live_done` → `live: true` and nothing re-queued (a restart would only
  redo it); otherwise it queues and answers `live: true` (optimistic). A
  batch-backed episode answers `live: false` with the same sentence.
  `search_release`/`_refetch` queue `remux_live` after adding a streaming
  single when the episode has a demanded want (a demand that arrived before
  there was a download). `remux_live`: payload `{episode_id}`, dedupe
  `remux_live:<id>`, priority 5 (`LIVE_PRIORITY`), cap group
  `MAX_LIVE_REMUXES` (§2), advisory lock `('remux_live', id)`.
- **The handler.** Refuses (`stage=refused`, `reason`, directory removed)
  unless: the episode is `downloading` (in `downloaded`…`preparing` it ends
  `idle` and leaves what is there), a `kind=single` torrent row not in a
  decided state exists, a user's live want has `demanded_at`, the largest
  video file of `torrents/files` (the `VIDEO_EXTENSIONS` rule) is `.mkv`, its
  path — `save_path_for(id)` + the qBittorrent name through `host_path`,
  resolved — lies inside `downloads/<id>/`, and the **pre-match gate**
  passes: `library.prematch.prematch()` parses the file's base name and runs
  `matcher.match` with the download prior `(anime_id, number)`, then the
  match job's own refusals in order (nc/batch name, no candidate, season
  conflict, `prior_season_mismatch`, no episode number, `auto_links`
  threshold and title floor), plus: the best candidate is this episode and a
  number in the name equals it. Nothing is indexed. It also refuses a file
  whose summed listed offset disagrees with qBittorrent's `piece_range`
  (`offset // piece_size != piece_range[0]`, or no range on a file that is
  not first): BEP 47 pad files and v2 padding are not listed, and the front
  would be wrong. Then it cuts into `live/<id>` (emptied) — or, when a
  playlist with segments is being served there, into `live/<id>.new` (see
  Restart) — waits for the metadata
  (`torrents/files`, `torrents/properties.piece_size`) and for the front to
  reach `LIVE_HEAD_BYTES` (8 MiB), opens the source (`open_confined`: after
  the open the descriptor's real path — `/proc/self/fd` on Linux,
  `F_GETPATH` on macOS — must lie inside `downloads/<id>/`), and ffprobes the
  head through a pipe (`-f matroska pipe:0`; the MKV header's Segment
  duration is `expected_duration`). A head that does not probe (fonts
  attached before the first cluster) is waited for at twice the size, up to
  64 MiB, and refused as unreadable past that or once the whole file is in.
  It builds the plan, **refuses a head with no duration** (the guard below
  needs one), and requires `copyable()`. It writes
  `owner.json` (`{job_id, info_hash, file_index, file_size, path, width,
  height, subtitle_lang, audio_lang, audio_copy, expected_duration}`) and a
  provisional `remux.json` (codecs from the head, bandwidth = 1.5 × the
  file's mean rate, `mpegts` filled in once the first segment exists, from an
  ffprobe of `init.mp4` + `seg_00000.m4s` concatenated in `_work/` — never of
  the growing playlist, which libavformat opens near its live end; the
  remaining offset of about 83 ms early in a session, until adoption measures
  the VOD playlist, is accepted), and
  runs `remux_args(plan, …, live=True)` (`-f matroska -i pipe:0`,
  `-hls_playlist_type event`, `temp_file`, and `-flush_packets 1` on the
  subtitle output — ffmpeg's 32 KiB output buffer is larger than a whole
  episode's ASS, so without it `_work/sub.ass` stays empty until ffmpeg
  exits and nothing is subtitled while the episode downloads) with ffmpeg's
  stdin fed by the reader.
- **The front.** Every poll (2 s once caught up): the torrent row's state
  (`cancelled`/`stalled`/`evicted`/`rejected`/`missing` or the row gone →
  exit, directory removed, `stage=gone`), the episode still in
  `downloading`…`preparing`, `torrents/info` (gone → exit), and
  `torrents/pieceStates`. `contiguous_bytes(states, piece_size,
  file_offset, file_size)` counts state-2 (hash-checked) pieces in a row from
  the piece holding the file's first byte (`file_offset` = the sizes of the
  files before it), clamped to the file: first/last-priority pieces at the end
  count for nothing until the gap closes. File size and mtime are never used
  (qBittorrent pre-allocates).
- **The reader.** `FrontGatedReader` `pread`s at most `min(1 MiB, front −
  position)` per write, and at the front sleeps and polls; when the front is
  the whole file (every piece hash-checked — the client's "complete" is not
  awaited) it closes stdin (ffmpeg then writes `ENDLIST`). A `drain` that
  takes over `DRAIN_TIMEOUT_SECONDS` (60) is a `TranscodeError` (ffmpeg hung);
  an ffmpeg that has exited while the reader waits is noticed at once. No
  front movement for `LIVE_IDLE_MINUTES` (10) — also when the file is shorter
  than the front — → ffmpeg's process group is killed (no `ENDLIST`; the
  playlist stays servable), a new `remux_live` is queued with `run_after =
  now + 5 min` and `requeues` + 1, `stage=idle`; after
  `MAX_IDLE_REQUEUES` (12) in a row the job ends `gone` ("no progress after 12
  tries") and the directory goes. A segment longer than the target duration
  is logged once.
- **Payload** (on the pattern of `offline_copies`; no table): `stage`
  (`waiting` → `remux` → `live_done`, or `idle`/`refused`/`gone`), `reason`,
  `front_bytes`, `file_size`, `front_seconds` and `segments` (of what the
  router would serve), `expected_duration`, `download_progress`, `seeders`
  (tracker's, else connected), `dl_speed`, `width`, `height`,
  `subtitle_lang`, `info_hash`, `file_index`. Written at most every 5 s, with
  `locked_at` every 60 s.
- **Restart.** Every start feeds from byte 0; the output is deterministic
  (same bytes in → same `seg_NNNNN.m4s` names and bytes; asserted by the slow
  test). Over a served playlist the restart cuts into `live/<id>.new` and
  swaps it in (`live/<id>` → `.old`, `.new` → `live/<id>`, `.old` removed;
  ffmpeg's working directory follows the rename) once it serves as many
  segments as the old one, or its end; an idle exit before that discards
  `.new` and leaves the old playlist served. A non-zero ffmpeg exit, or an
  exit before the whole file was fed, removes the directories and raises for
  the runner's retry.
- **Adoption.** The download completes, `poll_qbit` hands it to the matcher,
  `link` queues `remux`. Before probing, `remux` adopts at once when
  `live/<id>` already has its `ENDLIST` (even if the `remux_live` row is
  still finishing: it sees the episode `ready` and stops); otherwise it waits
  up to `LIVE_ADOPT_WAIT_SECONDS` (15) while a `remux_live` is running, then
  remuxes the file itself. `adopt_live`: `owner.json` must name the linked
  `MediaFile` (same resolved path, same size on the row and on disk),
  `video.m3u8` must hold `ENDLIST`, `validate_output` must pass. Then
  `EVENT` → `VOD`, `_work/sub.*` → `subs.vtt`, `remux.json` rewritten with the
  measured first-frame PTS and peak bandwidth, `_work/` and `owner.json`
  removed; then the `renditions` row (`kind='remux'`) and `preparing →
  ready` are **committed first** and only then `publish_adopted` renames
  `live/<id>` → `renditions/<id>`; in that instant the ready route
  (`_ready_dir`) falls back to `live/<id>` when `renditions/<id>` does not
  exist, so the player's no-store playlist never 404s; `stage=done,
  adopted=true` — no second ffmpeg. Otherwise the ordinary remux runs and removes `live/<id>`
  only when no `remux_live` of the episode is running (a running one sees the
  episode leave its states and removes its own).
- **Leftovers.** `sweep_live_leftovers` (worker start, after orphans are
  reclaimed, and every hourly `retention_sweep` outside dry-run) keeps
  `live/<id>` only while `live_servable` would serve it (or its job is
  running), and `live/<id>.new` only while its job is running; anything else
  under `live/` — another episode state, a refused or
  gone or failed job, a file of the download in review, a non-numeric name, a
  link (unlinked, never followed) — is removed. `live/` is one of retention's
  `allowed_roots`.
- **The duration guard.** `record_progress` refuses a completion (not the
  position) on a non-`ready` episode a live remux stands behind (its newest
  `remux_live` pending, running, or done `idle`/`live_done`) when the
  reported duration is under `LIVE_DURATION_GUARD` (0.9) × the newest
  recorded `expected_duration` — and **outright when none is recorded**
  (`media.names.live_duration`, `truncated_duration(..., live=)`): no MAL
  write can follow from a truncated duration, whatever the client. Retention
  counts `remux_live` among the jobs reading a source
  (`copies.SOURCE_READER_TYPES`).

### 5.4 Streaming
- `GET /media/{episode_id}/index.m3u8` and `/media/{episode_id}/{segment}`
  are served by the API with session auth; playlists are rewritten so segment
  URLs stay under `/media/…`. Caddy proxies `/media` to the API (no direct
  static exposure). Range requests supported on segments.
- Client uses hls.js with `xhrSetup` sending credentials.
- `GET /media/{episode_id}/episode.mp4` downloads a ready episode as one MP4
  file (FR-S7): the same files, concatenated on the fly. See §5.4a. Since M19
  it is the **fallback** for Keep offline, used when no small copy can be made.
- `GET /media/{episode_id}/offline.mp4` serves the small offline copy (FR-P6,
  §5.3b). See §5.4a.
- **Play on demand, client side (M20 T5, FR-A14).** A play button on a
  not-ready episode navigates to `/watch/{id}` with router state
  `{demand: true}` (`WatchState`): the show row when `EpisodeOut.fetchable`
  (since M21 simply aired and not ready, with the page-level
  `AnimeDetail.demand.refusal` telling the client when a click would be
  refused, so it agrees with `demand`), and Home's Continue
  watching / Ready to watch tiles whose episode is not `ready` and not on the
  device. `PlayerView` then calls `POST /api/episodes/{id}/demand` before it
  enables the `/play` query (skipped when a device copy plays), and also once
  when `/play` answers `pending` with no device copy and `pending.demanded`
  not true (M21: the press is the demand; it also surfaces a cap, paused or
  held refusal; never once per poll). `usePlayInfo`'s
  `refetchInterval` re-asks every `PENDING_POLL_MS` (3 s) while the answer has
  `pending` and no `playlist_url`, and never once the query is in error (a
  pending answer that became a 404 stops the poll); after an accepted demand
  a 404 is asked again up to `DEMAND_NOT_FOUND_RETRIES` (3) times, 3 s
  apart, before "Episode not ready" (the reconciler may lag the 202);
  `PendingView` shows `pendingLabel()` —
  "Searching" (wanted/searching), "Downloading 43 %" (floored) with seeders,
  "Preparing" (downloaded … preparing) — and the page becomes the player when
  the URL arrives. A 409 (`demandRefusal()` reads `detail.{code,message}`)
  renders `DemandRefused`: the server's sentence, no spinner, the query
  disabled so nothing polls. The end overlay offers Next on
  `next.fetchable`: it demands, then navigates with `{demanded: true}` (the
  player does not ask again); a refusal is the sentence in the card.
- **M21 client as built (T6; spec FR-A14, FR-W7, §5).** `Show.tsx`
  `EpisodeRow`: every aired episode is a target — a ready row (or one on the
  device) plays; a not-ready row with `EpisodeOut.fetchable` (aired ∧ not
  ready) opens the player with `WatchState {demand: true}` from its title and
  from a Play chip (`title` hint "Arc fetches it now; it plays as it
  downloads, or when the file is complete for a season pack."); un-aired rows
  are inert. **Every** row with `demanded` (a demand stays open, and counts
  toward the cap, until finished or stale, ready or not) reads "Fetching on
  request" — "Requested" on a ready row — with a ✕ (`useWithdrawDemand` →
  `withdrawDemand`, `DELETE …/demand`, then the show and home are
  refetched; a failure says "Could not withdraw that. Try again."). `refusalFor(anime, episode)` applies the page's
  one `demand.refusal` as the server documents it — `demand_cap` only to a
  row not already `demanded`, `acquisition_paused`/`storage_held` only to a
  row whose state still needs fetching (`not_wanted`, `wanted`, `searching`,
  `unavailable`, `failed`) — and a press it applies to says the sentence in
  the row (`RefusalToast`, `role="alert"`; for the cap with the open demands
  as links, `components/OpenDemandLinks.tsx`, each with its own ✕ that
  withdraws it in place and drops it from the list) without navigating; anything
  the page lets through is still judged by the player's own demand, whose
  409 is the truth. The hero's `playableEpisode` is the first aired episode
  not watched (FR-W5's flag, so the pass's own in rewatch), else the first
  ready one: ready or on this device → plain link, else the same demand link
  and refusal check ("Play episode X"). `RewatchControl` (`aria-pressed` "Rewatch",
  `useRewatch(animeId)` → `PUT`/`DELETE /api/anime/{id}/rewatch`, the cached
  show patched then refetched with home; the 409 sentence under it via
  `rewatchErrorMessage`) sits after Keep files, and an open pass shows the
  badge "Rewatching · ep `position` / `total`" with "Your list and
  MyAnimeList are left as they are." `SampleControl`, `useRequestSample`,
  `useCancelSample`, `sampleErrorMessage` and the `Sample` type are gone;
  `AnimeDetail.sample` is typed `null` for the release the server keeps it.
  `Player.tsx`: the demand is posted before `/play` on `state.demand`, or
  once per open when `/play` answers `pending` with `demanded` not true (a
  window or walk want too). **Under the cap** (a `demand_cap` 409) the
  `/play` query stays enabled: while the pending state is still on its way
  (`stillComing`: anything but `unavailable`, `not_wanted`, `missing`) the
  refusal is said above `PendingView` — the sentence, "It is still on its
  way for your list." when `downloading`, and the open demands with their ✕
  — and the poll goes on, so the episode plays live or when ready; otherwise
  `DemandRefused` replaces the wait and the poll stops (a ✕ there also
  refetches `/play`). Any other 409 stops the query as before; `PendingView` shows `pending.note` in
  place of "It plays here as soon as it is ready.", `pendingLabel` reads "No
  release found yet; Arc looks again every day" for `unavailable` (no
  spinner), and `awaiting_pick` adds a link to `/review#season-packs` (M21 T7:
  the Review page's "Season packs" section, which scrolls into view on that
  hash; shown to an admin only, as is the show page's row link); `DemandRefused`
  lists `demandRefusal(error).open` for `demand_cap`. The completion receipt
  is `receiptFor(result)`: "Rewatch finished. Your list was left as it was."
  on `rewatch_ended` (6 s, shown over the end card too; also after a manual
  mark that ends the pass), "Marked as watched" only on `newly_completed`
  outside a pass (`rewatching` false), else nothing. `useNextSeasonPress`:
  with `next_season.rewatch_carry` the touch is `PUT
  /api/anime/{sequel}/rewatch` and no list write (never the direct link),
  then the demand and the waiting player as before. The admin Rules tab edits
  `demand_max_open` and `batch_sweep_dry_run` (T1); the Storage tab shows
  the leftover pack files, the switch's state and a link to Rules (T8,
  §5.7). Home has **no** "Rewatch"
  label yet: the home rows carry the pass's marks but no flag saying a show
  is in a pass.

### 5.4a Streaming and playback as built (M8)
- **Subtitles above the controls (M22 T3, spec FR-S11), as built.** *WebVTT
  (remux):* Arc draws the cues. `player/subtitles.ts` gives the switch a
  painter (`CuePainter`: `arc` | `browser`): a track that is on is `hidden`
  while Arc paints — under hls.js `subtitleTrack` stays selected with
  `subtitleDisplay = false` (confirmed in hls.js 1.7.2's
  `subtitle-track-controller`: a hidden track keeps its id and its cues load;
  checked in Chrome, the cues arrive and fire `cuechange`), natively
  `track.mode = 'hidden'` — and `showing` only while the `<video>` is in
  picture-in-picture or Safari's native fullscreen player
  (`enterpictureinpicture`/`leavepictureinpicture`,
  `webkitpresentationmodechanged`, `webkitbegin/endfullscreen`), where only
  the browser can draw and `video::cue` (kept in `index.css`) styles it. Off
  is `-1` / `disabled`, as before. On the native path a `change` on
  `textTracks` re-applies the choice (Safari may flip a DEFAULT track to
  `showing`). `player/SubtitleOverlay.tsx`, mounted by `HlsVideo` (so inside
  the page's fullscreen container), follows the live subtitle track
  (`liveSubtitleTrack`: first subtitle/caption track not `disabled`, through
  `addtrack`/`removetrack`/`change`) and renders its `activeCues` from
  `cue.text` as React nodes — never HTML, and not `getCueAsHTML()` either:
  `<i>`/`<b>`/`<u>` become elements, every other tag (`<c>`, `<v>`, `<lang>`,
  `<ruby>`, timestamps, anything invented such as `<script>`) is dropped with
  its text kept, `<rt>`/`<rp>` text is dropped, a few entities are decoded,
  and React escapes the rest. Two stacks: the bottom one rests at
  `calc(6% + safe-area-inset-bottom)` and, while the chrome shows, is lifted
  by `translateY(-max(0, reservedBottom − rest))` (200 ms transition, killed by
  the global reduced-motion rule); the top one (`top: 6% + safe area`) holds
  cues placed at the top (`line` ≥ 0 with `snapToLines`, or a percentage
  under 50) and never moves. Look: white on a 60 % black box, 4.5vh, the UI
  font, a faint shadow. `aria-hidden`: the browser's own cues never reached a
  screen reader either. *Burned-in* (a device copy, `source.kind === 'file'`;
  or no text track, a rendition `subtitle_lang`, and `rendition.kind !==
  'remux'` — `/play`'s `episode.rendition` already carries `kind`, read as an
  optional field): `player/pictureFit.ts::fitAbove(container, aspect,
  reservedBottom)` gives `{scale, translateY}` (identity when the contain
  letterbox under the picture is already ≥ the reserve; else scale to the
  room above the reserve if taller, and move up just until the bottom edge
  meets it — never cropped), applied to the `<video>` as `translateY() scale()`
  with a 200 ms transition, identity while the chrome hides. *Measuring:*
  `player/useBarClearance.ts` measures, from layout offsets (transforms
  ignored, so a bar sliding out still measures where it sits), the distance
  from the player's bottom edge to the top of `barRef` (bar height + its
  12 px inset + the bottom safe area), with a `ResizeObserver` and window
  resizes; `reservedBottom` = that + 12 px (`SUBTITLE_GAP_PX`) while
  `chromeShown`, else 0. The top bar never moves subtitles. The doc block at
  the top of `Player.tsx` about burned subtitles under a 12 px bar is
  superseded. Given up: the viewer's iOS system caption style.
- **The player's chrome, as built (M22 T9, spec §5 Player, FR-S5).**
  Glass pills over the picture, no panel: white at 12 % with a 12 px
  backdrop blur each, never a blurred layer on another (menus are opaque).
  *Top bar*: back (48 px, 44 on a phone), the title in Sora over
  "Episode N · title", the **rendition chip** (`renditionChip`: "720p ·
  original" for a remux, "· converted" for the burn-in transcode plus its
  subtitle language "in the picture", "Device copy" for a file; `md` and up)
  and `OfflineButton variant="player"` restyled to the same glass. *Centre
  transport*: ±10 s discs (52/60 px) and the teal play disc (72/88 px), with
  the `Episodes` nav's two links laid over the row's ends (after the
  transport in the document). *Bottom block* = `barRef`, `role="group"`
  "Player controls": the scrubber (6 px track, 44 px hit area, live front in
  amber, buffered, played in teal, knob) over the pills — **Skip 1:25**
  (`skip(85)` through `seekTo`, so a live stream's front still governs it;
  shown while `position < 300` and 85 s ahead is inside the episode),
  **Mark watched** (same three states and names, a disc on a phone, words
  from `sm`), then **CC** (name "Subtitles", the language as `aria-hidden`
  text from `md`), the **audio chip** (`Audio · Japanese` via
  `Intl.DisplayNames`, a non-interactive span, `md` and up), the **speed
  menu** (`player/SpeedMenu.tsx`: a menu button "Speed 1×" over
  `role="menu"` of `menuitemradio` 0.75–2; arrows/Home/End/Enter/Space/
  Escape/Tab, focus returns to the pill, every handled key
  `preventDefault`ed so the window shortcuts skip it; the rate is set as
  `playbackRate` and `defaultPlaybackRate`, re-applied on `loadedmetadata`,
  held for this playback only — nothing stored or sent; open holds the
  chrome) and fullscreen. Every control ≥ 44 px; the bars sit inside the
  safe-area insets. *Motion*: the washes and the centre fade, the top bar
  and the bottom block fade and slide 8 px (`m.div`, `initial={false}`,
  200 ms, opacity and transform only; `MotionProvider` skips it under
  reduced motion). The block stays mounted while hidden and its slide is a
  transform, so `useBarClearance` (offsets) measures it where it rests: the
  subtitles (via `HlsVideo`), the toast shelf, the end card and the fatal
  strip all sit at its measured top + 16 px (fallbacks before a
  measurement). The page measures through a container element held in
  state, because `PlayerView` mounts on its loading view. *End card*: a
  glass card bottom-right above the block with an "Up next" kicker; once
  the media has **ended** and Next episode is on offer it reads "Next in
  N s" with a 40 px ring (`CountdownRing`: `stroke-dashoffset` from the
  seconds left, overridden by the `arc-countdown` keyframes the length of the
  countdown unless reduced motion) and at zero opens the next episode —
  **only when it is ready** (`next.ready`, which `loadPlayInfo` also sets
  for a downloaded neighbour). The countdown never demands: a next episode
  that is only fetchable gets the ordinary Next button and no countdown,
  and only the press demands it (the acquisition non-negotiable; fix round,
  2026-12-25). The primary keeps its name "Next episode". No countdown for
  Next season, with no next episode, after a report or mark that answered
  `rewatch_ended` (the pass's last episode), or once playback starts again
  after the end. Keep watching and Escape cancel it with the card. This
  replaces "`ended` advances nothing on its own" below.
- **`/play` for any aired episode (M21 T4, spec FR-A14, FR-W7).**
  `GET /api/episodes/{id}/play` (`api/playback.py`) answers in this order:
  an open demand of the caller's → waiting (`pending`); a trip copy the
  caller holds → `offline_only`; another live want → waiting; and,
  **new**, any other aired episode that is not ready → waiting with
  `demanded: false`, on which the player posts the demand once. 404 only
  for an unknown or un-aired episode. `PendingOut.note` carries
  `PLAYS_WHEN_DOWNLOADED_MESSAGE` when the episode is pack-backed, its live
  remux refused, or the source is an MP4 that cannot be cut live, and
  `PendingOut.awaiting_pick` is set while its pack waits for a person's
  file pick (§5.2 step 4). `next.fetchable` and `next_season`'s are aired ∧
  not ready ∧ no page-level refusal; M20's once-active coverage helper is
  removed (the refusal is read by `acquisition/demand_gate.py`'s
  `DemandGate`, in the demand's own order: the cap for an episode not yet
  demanded, the pause and the hold for one still to be fetched).
  `next_season.rewatch_carry` says the press carries an open pass on to the
  sequel (FR-W7 item 5).
  `AnimeDetail` (`api/anime.py`, `anime_schemas.py`) carries
  `EpisodeOut.fetchable` (aired ∧ not ready), `EpisodeOut.demanded`,
  `demand: {open, max, refusal: {code, message} | null}` and `rewatch:
  {started_at, position, finished_in_pass, total} | null`, and reads the
  watched fields through `rewatch.watch_view()`. `ready_to_watch`
  (`catalog/progress.py`) gains a rewatch branch (an open pass, any status:
  episodes not finished in the pass and not started since `started_at`),
  leaves open-pass shows out of the normal branch, and adds ready unseen
  episodes the viewer holds a live want on.
- **The live branch (M20 T6, FR-P8, §5.3d).** Every media route first asks
  `_live_dir`: for an episode that is not `ready`, `live_serve.live_servable`
  returns `DATA_DIR/live/<id>/` when the episode is in `downloading`…
  `preparing`, the newest `remux_live` job is pending/running (not
  `refused`/`gone`) or done with `idle`/`live_done`, the directory exists and
  is not a link (a link is a 404), it serves **at least one segment** (a job
  still waiting for the head hands out nothing: `/play` stays `pending`), and
  no file under `downloads/<id>/` is pending review or linked to another
  episode. Then: `index.m3u8` is the remux master generated from the
  live `remux.json` and the job's `width`/`height`/`subtitle_lang`;
  `video.m3u8` is **re-emitted** (`live_media_playlist`), never passed
  through — `#EXT-X-VERSION:7`, a fixed `#EXT-X-TARGETDURATION:8`
  (`LIVE_TARGET_DURATION`; ffmpeg cuts at 6 s, a longer segment is logged
  once, and native Safari keeps its seekable range 3 × the target behind the
  end, so 20 left an iPad a minute behind the download),
  `#EXT-X-MEDIA-SEQUENCE:0`, `#EXT-X-PLAYLIST-TYPE:EVENT`,
  `#EXT-X-START:TIME-OFFSET=0,PRECISE=YES`, `#EXT-X-INDEPENDENT-SEGMENTS`,
  the map, and only the segments whose files exist as plain files (the
  first missing one ends the list; no `init.mp4`, no segments), with
  `#EXT-X-ENDLIST` only when ffmpeg wrote it and every segment is there;
  `subs.m3u8` mirrors those bounds (the same target, 8, EVENT until ended) and
  `sub_NNNNN.vtt` is cut at request time from `_work/sub.ass|srt` as ffmpeg is
  writing it — complete lines only (a whole SRT block), cues starting past the
  last served segment held back, `X-TIMESTAMP-MAP` from the live
  `remux.json`; `init.mp4`/`seg_NNNNN.m4s` through `_serve` (link refusal,
  confinement, ranges, ETag). `Cache-Control: no-store` on every live
  playlist, `private, max-age=300` on live segments (never `immutable`),
  `private, no-cache` on live VTT. `episode.mp4` and `offline.mp4` never serve
  live. A `ready` episode is always served from `renditions/<id>`, so the
  same URLs keep working across the adoption. `/play`, for a caller with a
  live want on a non-ready episode that `live_servable` accepts, answers
  `playlist_url` (the same `/media/{id}/index.m3u8`), `live: {front_seconds,
  expected_duration, download_progress, seeders, ended}` from the job
  payload (`front_seconds` and `ended` from the served playlist; the download
  numbers from the newest job; `expected_duration` and the subtitle language
  from the newest job that probed), `pending: null`, `duration` =
  `expected_duration`, and `subtitles: {lang}`. `EpisodeOut.live_playable`
  (FR-A7's "downloading 43 % · playable") is the same test, computed in
  `episode_extras(live_settings=…)` by `live_playable_ids` for the show page
  and on `/play`.
- **A remuxed rendition (M20 T2).** The name vocabulary under
  `/media/{id}/` (`download.PART_NAME_PATTERN`, `\A…\z`) is `init.mp4`,
  `seg_NNNNN.m4s`, `video.m3u8`, `subs.m3u8`, `sub_NNNNN.vtt`; `index.m3u8`,
  `episode.mp4` and `offline.mp4` are literal routes. A name with a `/` in it
  (`..%2Fx.vtt`) reaches a catch-all `{name:path}` route registered after the
  segment route, only so the same pattern answers it with a 422. The disk
  holds `video.m3u8`, `init.mp4`, segments, `subs.vtt` and `remux.json`; the
  last two are never served as they are. For a `renditions.kind = 'remux'`
  row: `index.m3u8` is a **master playlist generated on request**
  (`subtitles.master_playlist`: `BANDWIDTH`/`CODECS` from `remux.json`,
  `RESOLUTION` from the row, and — when `text_subtitles` — one
  `EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="<lang>",NAME="English",
  DEFAULT=YES,AUTOSELECT=YES,URI="subs.m3u8"`; `STREAM-INF` names
  `video.m3u8`), `private, no-cache`, ETag over its content. `video.m3u8` is
  served like a playlist file. `subs.m3u8` is generated from
  `segment_bounds(video.m3u8)` (one `sub_NNNNN.vtt` per video segment, VOD +
  ENDLIST, `TARGETDURATION` = the video playlist's own), `private, no-cache`,
  ETag over `video.m3u8`'s size/mtime. `sub_NNNNN.vtt` is generated from
  `subs.vtt` with `vtt_segment` (cues that **start** in that segment; the last
  segment also takes cues starting after the video's stated end), header
  `X-TIMESTAMP-MAP=MPEGTS:<remux.json mpegts>,LOCAL:00:00:00.000`,
  `text/vtt`, `private, no-cache` (not immutable like a media segment: a
  re-remux with another subtitle language rewrites `subs.vtt` under the same
  URLs), ETag = digest of (name, index, size and mtime of `video.m3u8`,
  `subs.vtt`, `remux.json`) so a 304 costs no parse; the track is parsed in a
  worker thread and memoised (8 entries, keyed by inode/size/mtime); a missing
  `remux.json` is logged once per directory and defaults are used. The master
  only stats `video.m3u8` (a link is a 404) and `subs.vtt`: a row with
  `text_subtitles` but no plain `subs.vtt` on disk is treated as no text track
  (no `EXT-X-MEDIA`, `subs.m3u8` and segments 404; logged once). An index
  past the last segment, a rendition without a text track, or a transcode →
  404. The three source files are read with the directory opened
  `O_DIRECTORY|O_NOFOLLOW` and each file opened relative to it with
  `O_NOFOLLOW`, a regular-file check and a size cap, so a link at any of the
  names is a 404 and never followed. `episode.mp4` concatenates the parts
  `video.m3u8` names (else `index.m3u8`; a *linked* `video.m3u8` is refused,
  not skipped) and **answers 404 with a reason for a remux with
  `text_subtitles`** (FR-S7, Q7); `EpisodeOut.download_url` is null for one.
  `EpisodeOut.rendition` carries `kind` and `subtitles` (= `text_subtitles`),
  and `EpisodeOut.prepare_note` the payload's `fallback_reason` ("10-bit")
  while a `matched`/`preparing` episode's prepare job is the burn-in fallback.
- No playlist rewriting: ffmpeg writes bare relative URIs, so
  `/media/{id}/…` resolves by construction. Every media request carries the
  session cookie (same origin behind Caddy; Vite proxies `/media` in dev);
  hls.js is configured with `withCredentials`. `SameSite=Lax` means a
  cross-site `<video src>` embed would not carry the cookie, which is fine.
- Client: hls.js is a lazily loaded chunk, used whenever MediaSource exists
  (Chrome answers "maybe" to the HLS mime check yet cannot play a playlist
  natively, so `canPlayType` alone is not a signal); only a browser with no
  MediaSource (iOS Safari) gets the native `src` path; the player page renders outside the app shell; resume is
  automatic with a dismissible "Resumed from m:ss" notice; playback starts
  itself (below); a framework-free
  `ProgressReporter` posts every 10 s while playing, on pause, on seek
  (debounced), and on `pagehide` via `sendBeacon`, with a 2 s floor between
  ordinary reports.
- **The subtitle track and the duration rule, client half (M20 T3, FR-S10,
  FR-S4).** `/play` carries `subtitles: {lang} | null`
  (`SubtitlesOut.from_rendition`: non-null exactly when the rendition has
  `text_subtitles`; `lang` is `subtitle_lang`, or `und`; null while the
  episode is not ready) and, typed now for T6, `live?: {front_seconds,
  expected_duration, download_progress, seeders, ended}`. `HlsVideo` creates
  hls.js with `{ xhrSetup, startPosition, renderTextTracksNatively: true }`
  and sets `hls.subtitleDisplay = true` on the instance (hls.js 1.7 has no
  such config option). `startPosition` is the resume position when FR-S2
  would seek to it, else 0 — never hls.js's default, which on an EVENT
  playlist is the live edge. The track reaches the page two ways
  (`player/subtitles.ts`): with hls.js, the master's `DEFAULT=YES,
  AUTOSELECT=YES` subtitle rendition is auto-selected and rendered as a native
  `TextTrack`, and hls.js owns its mode, so the switch is `hls.subtitleTrack`
  (`-1` disables it and stops its segments loading) plus
  `hls.subtitleDisplay`; on native HLS (iOS Safari) the rendition appears in
  `video.textTracks`, and the switch is the first subtitle/caption track's
  `mode` (`showing` / `disabled`). `HlsVideo`'s `setSubtitles(on)` picks the
  right one; its `subtitles` prop (undefined = leave the track alone) is
  applied after `loadedmetadata`, on hls.js's `SUBTITLE_TRACKS_UPDATED` and
  `SUBTITLE_TRACK_SWITCH` (so its auto-select is undone for a viewer who
  turned subtitles off), on Safari's `addtrack`, and whenever the prop
  changes — none of which recreates the stream. The player's CC button
  (`aria-pressed`, beside fullscreen) exists only when `subtitles` is non-null
  and the source is the stream, not a device copy (burned in, §5.3b); the
  choice lives in `localStorage` under `arc:subtitles-off:<user id>` (`1` =
  off, absent = on), every access wrapped in try/catch, no server state, no
  shortcut. `video::cue` in `index.css`: white on `rgba(0,0,0,0.6)`, 4.5vh.
  **Duration:** `resolveDuration(media, server, live)` (in
  `ProgressReporter.ts`) returns the media's finite positive duration, else
  the server's — but when `live` (`/play` carried `live`) always the server's,
  never the element's (plan C8: an EVENT playlist's finite, growing duration
  would let 90 % of what has downloaded complete the episode and write to
  MAL). Every report, local position, seek limit, `End` and the resume check
  go through it. T6 adds the server-side guard in `record_progress`.
- **Live playback, client half (M20 T7, spec FR-P8, FR-S2, FR-S6).** "Live"
  is `/play` carrying `live`; "active" is live, `!live.ended`, and the source
  is the stream — a device copy of the episode (`kind: 'file'`) gets no live
  UI, no clamps and no poll (`usePlayInfo`'s `pollWhileLive: false`). While
  live, the player's server duration is `live.expected_duration` (falling
  back to `duration` only if that is 0). **Duration after live**
  (`measureDuration`): the page remembers the expected duration of any `live`
  answer it saw (state, set during render) and, once `live` is gone (adopted
  between two polls, with hls.js still holding the partial playlist), takes
  the element's duration only when it is ≥ 90 % of that expected one, and the
  larger of the two before — so no completion and no MAL write can come from
  a stale, truncated duration. Every report, local position, seek limit, End
  and the resume check go through `measure`. The pure rules are in
  `client/src/player/liveSeek.ts`: `planSeek(target, front, current) → {now,
  pending}` (immediate at or below `max(front − 1 s, current)`, else `{now:
  that edge, pending: target}`); `settlePending(target, {front, position,
  ended, finalFront})` → `jump` when `front ≥ target + 6`; once ended (or
  adopted), `jump` held to `front − 1` when the front is within 6 s of the
  target, or to the end once the element's front has reached `finalFront`
  (the last `front_seconds`, or the adopted `duration`: a target past the real
  end resolves there); `drop` when the playhead got there itself; else
  `wait`; `clampToFront(target, front, current)` for → and End (held to
  `max(front − 1, current)`); `readFront(video.seekable, fallback)` (the last
  seekable range's end). **What a seek can reach** is the element's range or
  the playhead, whichever is further: measured in Playwright WebKit
  (2026-10-13, native HLS), Safari's seekable end trails the playlist's end by
  three target durations (60 s at `TARGETDURATION:20`, 24 s at 8), it plays
  past that end, and it reports no range at all at first; a seek beyond the
  range is clamped by Safari to the range's end. The playhead counts, so a
  backward seek from past Safari's range is always made. → and End are held to
  the larger of the element's front and the server's `front_seconds`. The bar
  draws `max(element front, front_seconds)`, so it never moves backwards when
  Safari's range first appears. Adoption is not a shortcut for a pending seek:
  it waits for the element's range like an ended download. `liveStatusLabel`
  ("Downloading — 43 % · 12 seeders · will jump to 12:30"); `fewSeeders` (<
  `FEW_SEEDERS` = 3, the default of `min_seeders_warn`, which `/play` does not
  carry). In `Player.tsx`, `seekTo` (scrubber, ±10 buttons, the resume) plans
  through `planSeek`; a pending target is a ref (read by timers) plus state
  (drawn); a key seek clears it. While a **resume** is pending, the reporter
  and the device's position are given the resume target, not the playhead
  parked at the front (which would overwrite the viewer's place). A
  `FRONT_CHECK_MS` (1 s) interval (running while active or while a seek is
  pending), and a 0 ms timeout whenever the `live` object changes, re-reads the
  front and settles the pending seek (all state set in timer callbacks; the
  `react-hooks` set-state-in-effect rule). The resume beyond the front is a
  pending seek marked `resume`, whose "Resumed from" notice comes with the
  jump; hls.js's `startPosition` is `planSeek(resume, front_seconds).now`. The
  scrubber's front bar (`data-testid="live-front"`, under the buffered bar)
  and the status pill (`live-status`, shown with a pending seek or when the
  playhead is within 2 s of the front) exist only while active. **Polling**
  reuses `usePlayInfo`: `refetchInterval` returns `LIVE_POLL_MS` (5 s) while
  the answer is live, not ended and has a playlist URL, and keeps polling
  through a failed request (not a 404); the page renders its error states
  only when the failed answer has no `playlist_url`, so a failed poll never
  tears the video down. Ended or adopted (`live` gone) stops the poll; the
  playlist URL is the same, so `HlsVideo` keeps its instance and nothing
  reloads. **hls.js
  config while live** (`HlsVideo`'s `live` prop, read at creation):
  `liveSyncDuration: LIVE_SYNC_DURATION_S` (86 400 — the sync point is
  clamped to the playlist start, so hls.js never seeks towards the front),
  `liveMaxLatencyDuration: undefined` (with the count default of Infinity:
  no "too far behind" seek), `maxLiveSyncPlaybackRate: 1` (no catch-up
  rate). **Native (Safari):** on the first `loadedmetadata` per source,
  `HlsVideo` puts the element at `startPosition` if it is more than 0.5 s
  away (Safari may have honoured the edge rather than `EXT-X-START`);
  `video.duration` (possibly `Infinity`) is never consulted for that, and
  `measureDuration` ignores it.
- **Autoplay, as built (M16 batch 4, FR-S1, owner 2026-09-17).** `onReady`
  (i.e. `loadedmetadata`) does the resume seek and then calls `beginPlayback`,
  behind a ref so it happens once per page and never in a loop: `await
  video.play()`; on rejection `video.muted = true` and one more attempt, which
  raises the "Tap to unmute" pill; on a second rejection `muted` goes back to
  false and nothing else happens — the control bar's play button is already on
  screen and is the fallback, and no error is drawn, because a policy refusing
  audio is not a fault. The pill and the completion receipt share one shelf
  108 px above the bottom edge (a flex column, so both can be up), and the pill
  is retired by *anything* that unmutes: its own press, or `m`, which reaches
  it through `HlsVideo`'s `onVolumeChange` — the element stays the truth about
  mute and the flag only follows it. `playQuietly` wraps the other two
  `play()` callers (the play button, the space shortcut) so a refusal there is
  not an unhandled rejection either. Two consequences worth knowing: the first
  progress report of a session is now the *resume* position rather than the
  pause that used to start playback, and `?paused=1` was **not** added — no
  route in the app has a reason to open the player without playing, and a flag
  nothing sets is a branch nothing tests.
- **The mark-watched control (M16 batch 4, FR-W3/FR-W5, owner 2026-09-17).**
  One button, and the glyph inside it is the *action*, not the state: an
  outlined ✓ labelled "Mark watched" before, a filled ✕ labelled and titled
  "Mark unwatched" after. The fill/outline pair is the Show page's
  pressed-pill treatment, so the two places Arc offers this agree about which
  state is which; only the glyph differs, because the player has room for a
  glyph and no word. The third state is untouched: an episode watched by list
  progress alone (`watched_source == 'progress'`) keeps the non-actionable
  filled ✓ pill with the "Unwatch from the latest watched episode down"
  tooltip — there is no action there to name.
- **The end of an episode, as built (M16 batch 3, FR-S5, owner 2026-09-17).**
  Two moments, and the client tells them apart by *which fact it is reacting
  to* rather than by a threshold of its own.
  - The **completion receipt** is raised by the one progress response whose
    `newly_completed` is true — the server's once-per-(user, episode) answer
    (below) — so a rewatch never raises it and the client carries no rule
    about rewatches at all. It is a `role="status" aria-live="polite"` pill of
    the same glass the resume notice wears, bottom-left and 108 px up so it
    clears the control bar whether or not the bar has faded, reading "Marked
    as watched". Four seconds on a timer keyed to the flag, a click on the
    pill puts it away sooner, and it carries **no button**: nothing is being
    asked. The manual "mark watched" control raises no toast — it flips its
    own glyph, which is a receipt already.
  - The **end-of-episode card** is derived, not stored: it is up while
    `ended || (total > 90 && total − position <= 90)` and the viewer has not
    dismissed it. Deriving it means a seek backwards out of the window takes
    it away by the same rule that brought it, and the only thing that has to
    be remembered is the viewer's "no". *Keep watching* — and `Escape`, which
    is deliberately not `preventDefault`ed so the browser can still leave
    fullscreen on the same key — sets that flag for the rest of the playback;
    the page is keyed on the episode id, so the next episode starts with it
    cleared. The card is a glass panel above the control bar over a bottom
    gradient, not the black wash it replaces: the episode is still playing
    during the last ninety seconds, and the scrim is `pointer-events-none` so
    a click on the picture still pauses it. **Next episode** is the primary
    and is drawn only when there is a next episode and it is ready; when it
    exists but is unprepared, or there is none, the card's line says which and
    no dead button is drawn under a sentence that has already explained
    itself. Nothing is focused on mount, so FR-S6's window shortcuts keep
    answering, and `ended` advances nothing on its own. Both the pill and the
    card are children of the element the page hands to `requestFullscreen`,
    which is what keeps them visible in the mode an episode is most likely to
    be finished in. The `>90 s` guard keeps a file shorter than the window
    itself from opening with its own end-of-episode card; such a file still
    gets it on `ended`.
  - The ⟲10 / ⟳10 skip glyphs were redrawn in the same pass (owner: the arc
    was on the wrong side). One drawing — a ring open on the **left**, running
    the long way over the top, with a corner arrowhead at the top of the
    opening pointing down into it, which is anticlockwise — mirrored about the
    vertical for the forward control. The digits sit outside the mirrored
    group so "10" never comes out backwards.
- `newly_completed` is derived from the upsert's `RETURNING old.completed`
  (PostgreSQL 18), so it fires exactly once per (user, episode) even when
  concurrent reports share a timestamp; this pins the database floor at 18. Media routes resolve the target path and refuse anything not
  inside the rendition directory or that is a symlink. All path ids are
  bounded to int64 (422 beyond). A partial index on in-progress watch rows
  backs continue-watching (migration 3).
- Continue watching is decided by the saved position alone and ignores
  `completed`: a row is listed when its position is ≥ 30 s
  (`CONTINUE_MIN_POSITION_S`) and short of **both** ends of the episode —
  `position < duration × COMPLETION_FRACTION` (the same 90 % FR-S4 calls
  watched) **and** `position <= duration − CONTINUE_TAIL_S` (three minutes),
  whichever bites first (M16 batch 4, owner 2026-09-17). Two comparisons
  rather than one `least`, because the edges differ: the completion mark is
  reached *at* 90 %, while "less than three minutes left" still lists an
  episode with exactly three minutes left. Newest `updated_at` first, so a
  rewatch stopped half-way is offered and resumes where it stopped (`/play`
  carries `resume_position` for completed rows too), while an episode watched
  to the end falls off by the bounds rather than by the flag. Both bounds are
  tighter than `RESUME_MAX_FRACTION`, so everything the shelf offers resumes
  where the card says; the reverse does not hold, and deliberately — an episode
  at 92 % resumes if the viewer opens it and is simply not *offered*. A file
  under three minutes long therefore never reaches this shelf at all. What
  replaces a finished episode is its successor on Ready to watch: past the
  completion mark the row is `completed` (so `ready_to_watch`'s `NOT EXISTS`
  excludes it) and the FR-S4 advance has put the next number above
  `list_entries.progress`. Nothing else reads the shelf's rule: completion
  still drives the MAL push, the once-only list advance, and the watched marks.
  **The episode must be playable somewhere** (owner, 2026-10-08): `ready`,
  **or** the caller has a `trip_episodes` row of one of *their* trips with
  `delivered_at` set and `released_at` null, whatever the trip's state — a
  correlated `EXISTS` in the same query, so an episode in two of the caller's
  trips is still one row. Those non-ready rows carry
  `ContinueWatchingEntry.on_device = true` (false on every `ready` row) and
  the card reads "On this device"; `/watch/{id}` plays the device copy.
  Ready to watch and Catch up are unchanged: the first is about what the
  server streams, the second counts aired episodes above list progress
  whatever their file.
  The query no longer matches migration 3's `completed = false` predicate, so
  it is served by the full `(user_id, updated_at)` index instead.

- **Download a ready episode as one file (FR-S7, owner 2026-10-04).**
  `GET`/`HEAD /media/{id}/episode.mp4`, in `arc/api/media_stream.py` beside
  the HLS routes and under the same router-level session dependency; the pure
  half (playlist → parts, range arithmetic, ETag, filename) is
  `arc/services/media/download.py`. fMP4's `init.mp4` followed by every
  segment in playlist order, byte-concatenated, is a valid MP4 (ffprobe reads
  its duration and decodes it cleanly), so the response is a **virtual
  concatenation** of files already on disk: no ffmpeg, no temp file, nothing
  buffered beyond one 1 MiB read. The part list comes from `index.m3u8`, not a
  directory listing, and is strict: one `#EXT-X-MAP` naming `init.mp4` before
  any segment, every segment a `seg_NNNNN.m4s` name (the router's own
  `SEGMENT_PATTERN`, now defined once as `PART_NAME_PATTERN`), no duplicates,
  an `#EXT-X-ENDLIST`, no byte-range/key/discontinuity tags. The playlist and
  every part get the segment route's no-symlink + regular-file checks, and
  confinement by construction (separator-free names under a directory
  descriptor): the directory is opened once (`O_DIRECTORY|O_NOFOLLOW`) and held
  for the life of the response, and the playlist (capped at 1 MiB) and every
  part are looked up and opened relative to that descriptor (`dir_fd=`,
  `O_NOFOLLOW`), so no path is re-resolved mid-stream; each part's
  `(st_dev, st_ino, size, mtime_ns)` is recorded and compared again when it
  is opened. Any miss — not `ready`, a foreign name,
  a link, a missing part — is the router's one 404 plus a warning, never a
  partial file. Headers: `Content-Type: video/mp4`, `Content-Length` = sum of
  parts, `Accept-Ranges: bytes`, `Cache-Control: private, no-cache`, a strong
  `ETag` = total size + SHA-256 over every part's (name, size, mtime_ns) so a
  `force` re-encode moves it, and `Content-Disposition: attachment` with
  `filename="<ascii>"` + `filename*=UTF-8''<pct>` built from the database
  (`preferred_title` + `" - NN.mp4"`, unsafe characters replaced, 80-char
  cap). Single ranges (`N-M`, `N-`, `-N`) → 206 with `Content-Range`;
  multi-range → the whole file as 200; unsatisfiable → JSON 416 with
  `bytes */<total>`; malformed → JSON 400. `If-None-Match` → 304; `If-Range`
  is a strong exact comparison and anything else (stale, weak, a date) gets the
  full 200. This is the contract the later in-app offline downloader is built
  on (8 MB ranges, keep the first ETag, restart if it changes, check the
  `Content-Range` total). For that client: a 200 (not 206) answer to a ranged
  request, or a changed ETag or `Content-Range` total, means abort that body
  and restart from zero — never append it to what is already stored. The body streams through a `StreamingResponse`
  subclass that `aclose`s its generator so a disconnect closes the open part at
  once; each part is re-`fstat`ed on open and a part that changed since the
  headers were computed aborts the connection rather than splicing two
  renditions. The handler closes its DB session before the body starts
  (FastAPI ends `yield` dependencies only after a response is fully sent). The show page
  sends `EpisodeOut.download_url` (built by `download_url()` next to
  `playlist_url()`, set exactly when `rendition` is), and the player's `/play`
  payload carries the same field on its episode. **No UI links to the file**
  (owner, 2026-10-05: the "Save file" `<a download>` chip is removed): the
  route and the field exist for the in-app downloader (§5.4d). Caddy needs no change: `video/mp4` is outside its encode list and
  `reverse_proxy` streams and forwards `Range` as is.
- **`GET|HEAD /media/{id}/offline.mp4`** (M19 T1, FR-P6) — the small copy, a
  real file, so it goes through `_serve` like a segment: the router's session
  dependency (401), then the
  episode, the `offline_copies` row (must be `ready`) and
  `copies.may_fetch_copy(session, user, episode, copy)` — a `ready` episode's
  copy is any account's; a non-ready (trip-only) copy belongs only to the
  users holding a `pending` or `delivered` trip row on it (M19 T4, §5.4e part
  2). Any miss is the router's one 404. The
  path is `offline_path_for(id)` under `settings.offline_dir`; `_checked_stat`
  refuses a symlink by `lstat` and anything resolving outside that directory.
  Strong ETag `"<size>-<mtime_ns>"` (`download.stat_etag`, the same string the
  encode stored on the row), 304 on `If-None-Match`, Starlette's `Range`
  (206) and `If-Range` (a mismatch answers the whole file, 200), the JSON
  400/416 from `_JSONRangeErrors`, `Cache-Control: private, no-cache`, and
  `Content-Disposition` from `content_disposition` on the file's own answers
  (not on a 304). `last_served_at` is written at most hourly
  (`SERVED_TOUCH_SECONDS`) by a Core `UPDATE … WHERE` (no ORM flush; a row
  deleted meanwhile is zero rows, not an error), only on a GET that sends
  bytes (not a HEAD, a 304, or a range that will be refused), and the session is closed
  before the body starts. Registered before the segment route so the literal
  wins. `EpisodeOut.offline` and the two `/api/episodes/{id}/offline` endpoints
  are in §5b.

### 5.4b Home's own failures (M16, FR-W6)

The banner above the hero, and the fifth thing `GET /api/home` answers. **No
schema change**: both halves are reads of tables §4 already has —
`wants` + `episodes` for the first, `mal_write_log` for the second — and
nothing is written, not even a dismissal.

- **The rule is one pure query function**,
  `arc/services/catalog/failures.py::failures_for_user`, next to
  `progress.py` because it answers the same kind of question about the same
  page. Two queries, and a third only when it is needed:
  1. `FROM anime JOIN episodes JOIN wants` where the want is the caller's and
     **live** (`dropped_at IS NULL`, samples included), and the episode's state
     is `failed` or `unavailable` — the two states in spec §6 that mean
     "stopped, and not because it is finished". `wants` is keyed
     `(user_id, episode_id)`, so one row per episode falls out of the schema
     and there is nothing to deduplicate. Ordered `state_changed_at DESC NULLS
     LAST, id DESC`, capped at 20.
  2. `FROM mal_write_log JOIN anime` where the row is the caller's and
     `status = failed`, newest first, capped at 10 (`MAL_LIMIT`) — a push that
     failed on a whole list must not be the entire banner. `pending` is a write
     still on its way and `skipped` is FR-M5's non-write; neither is a failure.
     Nothing is excluded for having been *reverted*, because nothing can have
     been: a revert is only offered on a write that succeeded (`writelog.
     is_revertible` refuses anything but `ok`).
  3. `latest_transcode_jobs` — the same `DISTINCT ON (payload->>'episode_id')`
     the show page uses — for the episodes that came back `failed`, so the
     reason is the transcode's own `error_tail` (then `last_error`), trimmed
     with `trim_middle` to `REASON_LIMIT` = 160. Skipped entirely when nothing
     is `failed`, which is why `test_home_api`'s "jobs is read twice per page"
     still holds.
- **What a row carries**: a stable `key`, the kind, an ordinary
  `AnimeSummary` (so the card is named and linked like every other card on the
  page — `null` list status is normal here, since a sample has no list entry),
  one trimmed sentence, `since`, and then either the episode's id/number/state
  or the log row's id/field/old/new. Deliberately **not** an `EpisodeOut`: the
  row names an episode rather than rendering one, so it asks nothing of
  `episode_extras`' four lookups. The failure shows join the router's existing
  `list_status_for` call rather than adding one.
- **`since`**, in order: the episode's `state_changed_at` (the moment the thing
  being reported happened), then the failing job's `finished_at`, then null —
  never invented, because a failure with a made-up date sorts above real ones.
- **The key is the dismissal contract**: `episode:<id>:<state>:<since iso>` and
  `mal:<log id>`. The state is in it because a give-up and a broken transcode
  are two pieces of news about one row; `since` is in it because FR-A6 retries
  daily and the same episode failing again is a new failure. The log's id is
  enough on its own — it is append-only, so one id is one attempt for ever.
- **Client**: `Home.tsx`'s `FailureBanner`, above the hero, three rows and a "+N more" fold. Dismissal is `localStorage` only —
  one entry per dismissed failure under
  `arc:failure-dismissed:<user id>:<failure key>`, M16's How Arc works strip's
  precedent (removed in M21) with the failure key appended — and every access is wrapped, since the
  accessor throws in a browser set to block site data (the failure mode is
  "every row is shown", which is the right way round). On mount the prefix is
  scanned and any key the server no longer reports is **deleted**, which is
  what keeps a store that mints a key a day bounded. No endpoint, no column,
  no job: the server is told nothing about a dismissal, because one reader's
  attention is not a property of the failure.

### 5.4c Offline progress (M18, FR-S8)

Progress made while the device has no connection is kept on the device and
replayed later (owner, 2026-10-04; tightened after review 2026-10-05). One
schema change (`watch_progress.unmarked_at`, owner-approved 2026-10-05,
revision `4e76a09e547c`), no new dependency, no second road to MyAnimeList.

- **Client store** (`client/src/offline/store.ts`): a hand-written key/value
  layer over IndexedDB (database `arc`, version 1, one object store per
  concern in `STORE_NAMES` — today only `outbox`; `downloads`, `payloads`,
  `covers` and `session` are added later by appending and bumping
  `DB_VERSION`, the upgrade only ever creating missing stores). Every consumer
  takes a `KeyStore`: `get`/`put`/`delete`/`clear`, `entries` (one cursor, one
  transaction), and two atomic operations done inside one readwrite
  transaction — `update(key, decide)` (read, decide synchronously, write or
  delete) and `deleteIf(key, expectedId)`. Never rejects; falls back to memory
  wholesale when IndexedDB cannot be opened (a private window) and per value
  when one write fails (quota), flipping `isPersistent()` false. Another tab's
  upgrade closes this tab's connection (`onversionchange`).
- **Network** (`offline/network.ts`): offline is what requests *do* —
  `apiFetch` calls `reportOffline()` when `fetch` throws (not on an abort) and
  `reportOnline()` on any response; the browser's events are a hint.
  `isOffline(error)` in `lib/api.ts` is "no response at all".
- **The online path is unchanged.** `ProgressReporter` still posts
  `/api/progress` every 10 s and on pause/seek, and beacons on `pagehide`.
  `lib/playback.ts`'s `sendProgress` / `sendWatched` fall into the outbox only
  on a "not now" failure (no response, 5xx, 401, 408, 429; 404/422 throw as
  before) and resolve `{queued: true}`. On success they tell the outbox the
  server's `completed` answer (`noteCompleted`; an un-mark clears it).
- **The exit report** (B1): the reporter's beacon on `pagehide`/unmount is
  fire-and-forget. Offline, the sample is queued instead (it failed for
  certain, so past 90 % it may mint a completion). Online past 90 % it is
  queued as a **position only** (`recordPosition(…, {completion: false})`) —
  its fate is unknown, and the server judges a position against anything
  newer, such as an un-mark on the show page, while still completing the
  episode if the beacon really was lost. Nothing at all is queued past 90 %
  once the server has answered `completed: true` for the episode on this page.
- **Outbox** (`offline/outbox.ts`). Records `{id, kind: position | completion
  | unmark, user_id, episode_id, at (device ISO time, for the server only),
  seq (this device's order), position_s?, duration_s?, first_at, attempts,
  last_error?, problem?}`. **Order is `seq`**, never the clock; `nextSeq()`
  reads the stored maximum once behind one shared promise and chains every
  call after. Pending positions are keyed per (user, episode) and coalesce
  through `update` (higher `seq` wins, `first_at`/`attempts` carried over); a
  completion is created **as its own record** when a sample that failed to
  send reaches 90 % (unless the server already said completed, or one is
  queued since the last un-mark); completions and un-marks are keyed by id. A
  flush sends the **current owner's** non-problem records in chunks of 200 to
  `POST /api/sync` with the device's `sent_at`; one flush at a time in a tab
  (`inFlight`) and across tabs (`navigator.locks.request('arc-outbox')` where
  available). Results: `applied`/`stale` → `deleteIf(key, sent id)`, so a
  sample coalesced in mid-flight survives; `rejected` → copied to
  `rejected:<id>` with the reason, then taken off its pending key — never
  resent, never coalesced over, shown until dismissed; `retry`, a failed
  request, or no answer → stays pending with `attempts + 1` and `last_error`.
  Records waiting ≥ 10 min with ≥ 3 attempts are summarised as `stuck`. Never
  deleted automatically. Owner = the signed-in account (`useOutboxSession` in
  `RequireAuth`, which also wires the triggers — 15 s tick,
  `visibilitychange`→hidden and `pagehide` with `keepalive`, `online`, the
  observed network flipping back — and invalidates `['anime']` and `['home']`
  after a flush that removed records). Another account's records are never
  sent and never deleted, only counted. `refresh()` notifies only when the
  snapshot changed.
- **UI**: `useOutboxProblems()` → `{problems, pending, waiting, stuck,
  foreign, persistent, dismiss}`. Home's `FailureBanner` (§5.4b) renders
  `OutboxProblemRows`: one "Not synced" row per rejected record (✕ deletes
  it), "N offline records not yet synced — <last error>" for stuck records,
  a count for another account's records, and a warning when the queue is
  memory-only and something is waiting. `usePendingWatched()` maps episode →
  the state a queued mark/un-mark will set; the show page's watched control
  renders it as a disabled "Watched · pending sync" / "Unwatched · pending
  sync" chip instead of the button.
- **Server** (`arc/api/sync.py`, `arc/services/playback/sync.py`).
  `POST /api/sync` `{user_id, sent_at, items[≤200]}` → `{results: [{client_id,
  status: applied | stale | rejected | retry, reason}]}`, one per item in
  order. 409 when `user_id` is not the caller; 422 over 200 items; each item
  (even a non-object) validated on its own, a bad one `rejected`. Every `at`
  is **adjusted** (`adjust_timestamp`): shifted by the skew `now − sent_at`,
  then clamped into `[max(now − 30 days, 2024-01-01), now]`. The list entries'
  `updated_at` for the batch's un-marks are read once before anything is
  applied. Items apply in order, each in a savepoint; an exception rolls back
  that item alone and answers `retry` ("the server could not apply it just
  now") — `rejected` is only "episode no longer exists" / "not a valid
  record". Each item's `watch_progress` row is read `FOR UPDATE` first.
  - *position*: `stale` when `updated_at >= at`; else
    `record_progress(..., reported_at=at)`.
  - *completion*: `stale` when `unmarked_at >= at`; else
    `record_progress(..., force_complete=True, reported_at=at)` —
    `mark_watched`'s own path, so the list only goes up, one `progress` row
    (cause `watch`) with the previous value via `_advance_list` →
    `record_pending` → `enqueue_mal_push`, and `RETURNING old.completed` makes
    a repeat a no-op. The row's position is kept when it is newer; a
    number-less completion writes the rendition length. A newer completion
    leaves `unmarked_at` as history. Online completions are never judged
    against it: their `at` is now, which no recorded un-mark can be after.
  - *unmark*: `stale` when the row is completed with `completed_at > at`, or
    the list entry's pre-batch `updated_at > at` (the user changed the list
    after the un-mark); else `unmark_watched(..., reported_at=at)`.
  `reported_at` (keyword on `record_progress` and `unmark_watched`, `None`
  for every online caller) sets the row's `updated_at` — and `completed_at`
  when it completes — to the device's adjusted moment, via `greatest(…)` so it
  never moves backwards; list entry, activation and MAL log stay on server
  time. **`unmark_watched` records `unmarked_at`** (the adjusted moment or
  now, `greatest(coalesce(unmarked_at, t), t)`), and when it lowered a
  list-vouched episode with no row it writes one — not completed, position 0,
  only the un-mark — since that is the un-mark an old offline completion could
  undo; every other un-mark without a row still writes nothing. `_retreat_list`
  locks the list entry (`FOR UPDATE`, re-read) so two concurrent identical
  un-marks lower and log once.
  Known edge: the skew correction assumes the request's own latency is small
  next to the gaps being compared.

### 5.4d In-app offline episodes (M18, FR-S9)

**M22: keeping an episode the server lacks (T10, spec FR-A17), as built.**
The download button renders on every **aired** episode (`OfflineButton.tsx`,
`episode.aired`; un-aired rows have none) and in the player's waiting view
(`PendingView`); a row whose trip is kept on another device, or not yet
checked here, passes `keepable={false}` and offers nothing, as before. Ready
rows are unchanged. On a not-ready row a press calls
`DownloadManager.keep()` — **the only code that sends `POST
/api/episodes/{id}/keep`**, once per call, and only the button's click
handler calls it (never a poll, nudge, launch, sign-in, retry or service
worker; a test counts POSTs against presses over a long fake-timer run). It
reads `/play` for the snapshot, then posts: 202 → a record in its own
**`fetching` state** (no URL, no bytes, `serverFetch {episode_state,
progress, seeders}`), which the legacy `/offline` poll and re-ask never see
(`awaitingServer` excludes it, and `pause()` ignores it); 200 `ready` → the
record goes straight to `preparing` and `POST …/offline`; a 409
(`not_aired`, `keep_cap` + `open[]`, `acquisition_paused`, `storage_held`),
a 404 or no connection rejects and leaves no record — the button shows the
server's sentence in an in-page panel, with the open keeps linked for the
cap. A `fetching` record is read with `GET …/keep` only: every
`KEEP_POLL_MS` (20 s, the spec's beat) while Arc is visible **and** online
(a hidden page or a known-offline device skips the tick), on every nudge
(back on screen, back online), at sign-in and at launch (a reopened app
resumes with GET). `fetching` answers update the line ("Arc is fetching it
on the server: searching / downloading · 43% · 12 seeders / preparing it";
for `unavailable`, `NOTHING_FOUND`: Arc looks again by itself, or stop
waiting and press Download to search now); `ready` reloads `/play` for
`download_url` and moves the record to `preparing` → `POST …/offline` → the
existing path; a 404 fails it `unkept` ("Arc is no longer fetching this
episode for you. Press Download to ask again.") and nothing is asked again
until a press, which replaces the record; 401/403 → `auth`, read again
(GET) after sign-in; no answer → still `fetching` with the network sentence,
never dropped. "Tap to stop waiting" (the button, and Downloads' "Stop
waiting") is `stopWaiting()`: `DELETE …/keep`, then the record goes; if the
DELETE cannot reach the server the record stays and says so. Downloads shows
the row with a `Fetching on the server` chip (tone `arriving`) and the line;
the shell's in-flight badge counts `fetching`. The holdings report after the
download ends the keep on the server, as before.

Owner, 2026-10-04: "so i can use arc when traveling". Ported from Audiosey
(its spec §6 D1 and M0 spike, which ran on an iPhone), hardened after review
(2026-10-05). The server side is §5.4a's `GET|HEAD
/media/{id}/episode.mp4` (FR-S7), the small copy's `POST|GET
/api/episodes/{id}/offline` and `GET|HEAD /media/{id}/offline.mp4` (FR-P6,
M19 — same download contract as `episode.mp4`), and §5.4c's outbox. **The
service worker still never touches `/api` or `/media`**: offline media is not
served through it.

**Bytes: OPFS, one file per episode and copy** (`offline/opfs.ts`). The file
is `episode-<id>.mp4` (the full-size file) or `episode-<id>-o.mp4` (the small
copy, M19) in the origin-private file system — `fileNameFor(id, variant)`,
named from the numeric id and the variant only. The two names are
load-bearing: with one name, a small-copy start by one account would be
treated as sharing another account's full copy, get a 200 on its `If-Range`
and truncate it. Written only by a **sync access handle inside a dedicated module
worker** (`offline/downloadWorker.ts`) and read on the main thread as
`URL.createObjectURL(file.slice(0, size, 'video/mp4'))`: disk-backed, one live
URL at a time (minting revokes the last; `setOwner` and an unplayable file
revoke it too). The in-app control is shown only where
`navigator.storage.getDirectory` and `Worker` exist; elsewhere it is hidden
and the episode simply streams (there is no file link — FR-S7, 2026-10-05). `navigator.storage.persist()` is asked
on the first download. `listEpisodeFiles()` enumerates both forms
(`EPISODE_FILE = ^episode-\d+(?:-o)?\.mp4$`) for the launch sweep.

**The downloader** (`offline/download.ts`, pure, every dependency injected).
8 MB `Range` requests with `credentials: 'include'`, an `AbortController` per
request, and `If-Range` once an ETag is known. The resume offset is the file's
own size; a `fresh` command truncates the file first. Per §5.4a's contract: a
**200** to a ranged request, a **changed ETag**, a **changed `Content-Range`
total**, or a 206 whose span does not start at the offset, **ends past the
requested end**, or whose `Content-Length` disagrees with it → the request is
aborted and the body cancelled **unread**, and the file is truncated to zero
and fetched again; a body longer than its span after reading counts the same.
Three restarts with no chunk between them fail the download. Transport
failures, a body that dies mid-read and other statuses back off 1 s, 3 s,
10 s, then a steady 30 s, forever; a 429 waits at least its `Retry-After`;
400 / 401 / 403 / 404 are terminal. A file that is already whole when the
run starts (another account's copy) is confirmed with one `If-Range` request
for its last byte before it is `done` — the server authorises this account
and confirms the encode. **A write the device refuses** (owner incident,
2026-10-07): a write, flush or truncate that throws `InvalidStateError`,
`NotAllowedError` or `NoModificationAllowedError` (`isStaleHandleError`: a
handle iPadOS closed when Arc left the screen, and also what WebKit throws on
a full iPad) closes the handle, opens `createSyncAccessHandle()` again on the
same file, takes its `getSize()` as the offset and retries once — the same
bytes when the size is still the chunk's start (a partial landing is cut back
first), a fresh request with the same `If-Range` when it is shorter. A second
refusal ends the run `paused` with `reason: 'interrupted'` and the device's
words in `detail`; a `QuotaExceededError` ends it `paused` / `quota`, cut back
to the chunk boundary. Any other write error is `failed` / `error` with
`write: true`. The same three outcomes cover an open, size or truncate that
throws outside the write path (`runDownload`'s catch). Done only when the file's
size equals the `Content-Range` total (`size` otherwise). **Every terminal
message (`done`, `paused`, `failed`, `busy`, `released`) is posted only after the handle
is closed**, from the `finally`.

**The worker.** One file at a time; a `download` for the running file is a
nudge (ends a backoff) unless a pause for it is under way, in which case it
runs again after the file is closed; one for another file stops the current at
its next chunk and runs after it. A download waiting its turn that is paused
or replaced before it opens its file is answered with a terminal `released`
(not for the running file's own name, whose run answers for it), so the
manager's *releasing* set — and a delete deferred on it — never waits forever
(2026-10-07). Each run holds the Web Lock
`arc-download:<file>` (`ifAvailable`, per file name, so per copy); a second
Arc window gets `busy`. Every
message carries the manager's `run` id. Vite builds it as an ES worker
(`worker.format: 'es'`) into `assets/downloadWorker-*.js`, which the precache
glob includes.

**The manager** (`offline/downloads.ts`, a `useSyncExternalStore` store,
`useDownloads()`). One record per **(user, episode)** in IndexedDB
`downloads` (key `"<user>:<episode>"`): state, bytes, total, ETag, `fresh`,
reason, message, `variant` (`small` | `full`, M19), `url` (what is downloaded:
the copy's `url` or the `download_url`; `null` until the server has said —
such a record names no bytes on disk, so it neither shares, protects from
the sweep, nor is resumed into), `fullUrl` (the `download_url`, the
fallback), `serverProgress` (while preparing), `tripId?` / `confirm?`
(M19 T6's trips, below), and a **snapshot** of the player
payload from `GET /api/episodes/{id}/play` at start (`anime`, `episode`,
`duration`). States `preparing → queued → downloading → downloaded`, or
`paused` (`by-hand` |
`interrupted` | `network` — a message only, the worker keeps retrying |
`elsewhere`, another window holds the lock, retried on the next nudge |
`quota`, the device is out of space, which holds the queue) or
`failed` (`auth` | `gone` | `size` | `error` from the worker, and `quota` in
records from before 2026-10-07, which `hydrate()` brings back paused;
`evicted` | `unreadable` | `unprepared` decided here), each with a sentence. FIFO queue, one
active download with a run id; a message whose `run` is not the active one
is stale and may only update bytes. Screen Wake Lock held while one runs,
re-requested on return to the screen.

- **Never touching a held file.** `halt()` (pause, delete, owner change) puts
  the file name in *releasing* until the worker's terminal message for it; a
  delete while releasing is deferred to that message (`doomed`). `start()`
  clears `doomed` for its file. A start with no other record naming the file
  is `fresh` (bytes 0, no ETag, the worker truncates), so an orphan is never
  resumed into; `markUnplayable` sets `fresh` too.
- **`hydrate()` at launch** (`RequireAuth` → `useDownloadsSession`): a file
  whose size equals the total is `downloaded`; a `downloaded` record whose
  file is short or gone becomes `failed` / `evicted` (Try again, Delete); a
  failed record stays failed; everything else comes back `paused`
  (`interrupted`, or `by-hand`). Then every `episode-*.mp4` no record names is
  removed. Auth failures of the signed-in account resume.
- **Worker errors** (`error`, `messageerror`): the running record fails with
  a sentence, the worker is terminated and dropped (the next send boots a new
  one), held files count as released, and the queue moves on.
- **A write the device refused** (2026-10-07). A worker that reports one
  (`paused` with a `reason`, or `failed` with `write: true`) is *retired*:
  `pump()` terminates it (`dropWorker`, the same path as a worker error, which
  releases whatever was releasing) before handing out the next download, so
  that download runs on a new worker. The record itself: `quota` → `paused` /
  `quota` at once; `interrupted` → while on screen, straight back to the head
  of the queue on the new worker; off screen, `paused` / `interrupted` with
  `autoResume` and the "put in the background" sentence. A second device stop
  with no chunk between (`STRIKES_FOR_SPACE` = 2, counted in memory) is read
  as **out of space**: `paused` / `quota`. While any record of the account is
  paused for space, `pump()` starts nothing but the **probe**: the one
  paused-for-space record resumed (by the viewer, or by `resumeSuspended()`),
  at the head of the queue. Its first chunk landing lifts the hold (the other
  space-paused records go back in the queue); its failing puts it straight
  back. `estimate()` is never consulted for this: on iPadOS it is the
  browser's allowance, not the iPad's free space.
- `nudge()` on `visibilitychange` → visible and on `online`; it also asks
  the server about every record waiting on it, and runs
  `resumeSuspended()` — every `interrupted` record with `autoResume`, and one
  probe for space; never a record paused by hand, and nothing while the page
  is hidden. The trip auto-keep pass (`autoKeep`, every 60 s) runs it too.

**The start flow (M19, owner 2026-10-05).** `start({episodeId, url:
download_url})` loads the `/play` payload (a failure rejects, as before),
writes a `preparing` record (`variant: 'small'`, `url: null`) and `POST
/api/episodes/{id}/offline`. The answer's `codecs` first:
`codecsPlayable(codecs, canPlayType)` asks `<video>.canPlayType('video/mp4;
codecs="…"')`; `''` → the full file (null codecs are trusted). Then by
`state`: `available` → queue `url` as `small`; `queued` / `preparing` → stay
`preparing` with the server's `progress`; `failed` → `failed` / `unprepared`
(Try again asks again; a copy whose server job died also reads `failed`);
`unavailable`, or a **409 `source_gone`**, **409 `storage_held`** or **429
`copy_queue_full`** (`takesFullInstead`) → queue `download_url` as `full`; `none` on a poll → ask again (`POST`). 401/403 →
`auth`, 404 → `gone`; another error fails a request with a sentence and is
ignored on a poll. **No response** (or 502/503/504) to a request → `paused` /
`network` with `url: null`, asked again by the ticker — never dropped; to a
poll → keep waiting. **Polling:** while any record of the signed-in account
is `preparing` (or that network-paused request), one `setInterval` of
`POLL_MS` = 20 s runs, asking only while the page is visible; `nudge()`,
`setOwner(user)` and `hydrate()` ask at once. It is started and stopped from
`emit()`, so it never outlives the last waiting record. A request in flight
carries a token per key; `pause()`, `remove()` and a newer request forget it,
so a late answer is dropped, as is one for a record no longer waiting or not
the owner's. Pause or remove of a `preparing` record makes no server call
(the server keeps or expires its copy). `resume()` of a record with no URL,
or of a `small` record that failed `gone` (an expired copy), asks the server
again instead of refetching. **A `small` download whose worker fails `gone`**
(a 404 on a chunk: the idle sweep or a re-encode removed the copy) does this
by itself: the record goes back to `preparing` with `url: null` and
`reasked: true`, and the answer is followed as above (poll, a fresh download
of the new copy, or the full file). Only once: with `reasked` set, the next
`gone` stays `failed` / `gone` (Try again still asks); a `done` clears it. Queuing (`place`) applies the shared-file rule
per name: another account's record of **the same copy** is resumed or
confirmed; anything else starts `fresh`. `hydrate()` keeps `preparing`
records preparing and normalises a record with no `variant` to `full`. A
full-size copy already on the device stays as it is; there is no "replace
with the smaller copy" (one record per (user, episode) cannot hold both
files while the new one downloads).

**Trips (M19 T6, FR-A12, FR-S9 item 8).** `lib/trips.ts` (wire shapes,
`useActiveTrips` / `useCreateTrip` / `useCancelTrip` / `useAskAgain`, the
pure stepper, refusal and row-status rules), `components/Trip.tsx`
(`TripControl`, `TripPanel`), `offline/useTripAutoKeep.ts`.
- **Auto-keep.** `useTripAutoKeep(me)` is mounted by `RequireAuth` beside
  the downloads session; off for nobody signed in and where
  `canDownloadInApp()` is false. It is `GET /api/trips` (every active trip,
  oldest first — any number, one per show since 2026-10-28) as a query
  (`['trips','active']`) refetched every 60 s, on focus/visibility and
  reconnect, and when `lib/events.ts` sees an `offline_copy` event (which
  marks the show and the trips stale). Each answer runs `autoKeep(trips,
  manager)`, which skips every trip whose `device_id` is set and is not this
  device's (`DownloadManager.thisDevice()`, the `meta` store's `deviceId`,
  read once at hydrate; `lib/trips.ts` `tripIsHere` — a null `device_id`
  counts as this device's until the server records a claim; owner
  2026-10-30), and does for every other active trip in the list what it did for
  the one (a decline stays per trip and episode): an `available` episode with no record and not declined →
  `keepTripCopy({episodeId, tripId, url})`; an episode with a record →
  `adoptTrip(episodeId, tripId, url, etag)` (sets `tripId`; a downloaded
  copy of either size is confirmed at once — except a **re-made** one, below;
  a record waiting on the server, or a small copy that failed
  `gone`/`unprepared`, takes the trip's URL; anything else — paused by
  hand included — is left alone); then `confirmPending()`. Every
  confirmation and release names this device (`confirmDelivered(tripId,
  episodeId, etag, deviceId)`, `releaseDelivered(tripId, episodeId,
  deviceId)`); a 409 `trip_other_device` is final like a 404 — `confirm:
  'done'`, the file kept. `otherTripsReserve(…, here)` counts only this
  device's trips; `useThisDevice()` (`['device','id']`) feeds the show page
  and Downloads, where a foreign trip reads "Kept on another device" (panel
  rows via `tripRowStatus(…, elsewhere)`, episode rows with no keep button,
  a muted Downloads group) and keeps only Cancel trip; `useCreateTrip` and
  `useAskAgain` send `device_id`. Until the device id has been read (one
  IndexedDB read, not awaited by the launch) a trip that names a device is
  `tripPlace` `unknown`: drawn neutral ("Checking this device…", no Ask
  again, keep, Choose pack or out-of-space banner), never guessed to be this
  device's. A download of a trip another device has since claimed is no
  longer adopted or started by auto-keep; one already in the manager's
  queue, or stopped by the device (`resumeSuspended` is per record, not per
  trip), may still finish here, and its confirmation is then refused (409,
  final) — the viewer may delete it; a finished copy stays playable. Downloads with nothing on the device but
  another device's trips says "Nothing is downloaded to this device; the
  trips below are kept on another device."
- **A copy re-made on the server** (owner, 2026-10-28; §5.4e "Remake").
  `TripEpisodeOut.etag` is the copy's ETag whenever `url` is set. A
  `downloaded` **small** record with a non-null `etag` that differs from a
  non-null server `etag`, with a `url`, is replaced: the blob URL memo
  dropped, the record patched to `preparing` (`url`/`etag` null, `bytes`/
  `total` 0, `confirm` unset, `reasked` false, `replacedFor` = the server
  ETag), its file deleted (`dropFile`, the removal `remove()` uses — a file
  the worker still holds is doomed until it lets go; one another account's
  record holds is kept), then `place(key, 'small', url)` — the usual queue,
  a fresh download, confirmed with the new ETag on `done`. **The old copy
  goes first**: a swap interrupted by going offline leaves the episode with
  no copy until the device is back online (owner's call — swaps run while
  online, with the file ready on the server). **Any** ETag change on a held
  small copy re-downloads it (≈250 MB at 1080p HEVC), a re-make with the
  same settings included. Not while the episode is open in the player
  (`enterPlayer`; the next pass does it), not twice at once (`replacing`),
  and once per server ETag (`replacedFor`), so a server naming one ETag and
  serving another cannot loop the device. A replacement that throws (the
  old file cannot be removed) fails the record `gone` rather than leaving an
  unhandled rejection. `keepTripCopy` carries the ETag too
  (`TripCopyInput.etag`), so its fallback to `adoptTrip` replaces as well.
  A confirmation in flight for the old copy when the new one lands does not
  mark the new one confirmed: `confirm` re-checks the record's ETag when it
  settles and sends the new one. A full-size record, or a null ETag either
  side, is confirmed as before.
- **No `/offline` request for a trip copy.** That route answers a `ready`
  episode only (404 otherwise), and a trip-only episode never is; so
  `keepTripCopy` writes the record (`variant: 'small'`, `tripId`,
  `fullUrl: null`) and queues the copy's URL directly — `TripEpisodeOut.url`,
  the server's own, taken only while the phase is `available`
  (`tripCopyUrl(episode)`); an episode with `url: null` is not downloadable
  yet and its button stays the server's. A trip record
  with no URL is never polled on `/offline`, and a 404 there for one leaves
  it `preparing` for the hook rather than failing it `gone`.
- **Confirm and release.** The worker's `done` on a record with `tripId`
  sets `confirm: 'pending'` and `POST …/delivered {etag}`; success →
  `'done'`; 404/403 → `'done'` (nothing more to tell); anything else stays
  pending and is retried by `hydrate()`, `nudge()` (visibility, online) and
  every hook pass, one request in flight per record. `remove()` of a trip
  record sends `DELETE …/delivered` (best effort) and writes a decline
  (`trip-skip:<user>:<trip>:<episode>` in IndexedDB `player`) that the hook
  respects until "Ask again" (`forgetDecline`, then `POST …/again` for a
  delivered/expired episode, or `keepTripCopy` for an available one).
- **Show page.** `TripControl` (chip in the hero's actions, inline card:
  stepper 1..min(`trip_limits.max_episodes` — 50 for an older payload —,
  aired after `watched_through`, and — when the browser reports less —
  `tripRoomFor(estimate(), perEpisode, reserved)`: (free − `reserved`) ÷
  `fitBytes(perEpisode)` (`perEpisode` × `TRIP_FIT_MARGIN` 1.1, rounded), read by `useStorageRoom` when the
  card opens, said as the browser's estimate, the action off at 0;
  2026-10-07. `perEpisode` is the server's `trip_limits.copy_estimate_bytes`
  (`copyEstimateOf`, 260 MB for an older payload) and `reserved` is
  `otherTripsReserve`: for each episode of the account's **other** active
  trips still to come (phase searching/downloading/preparing/available/
  waiting_space), `fitBytes(perEpisode)` — the same margin on both sides —
  less what this device already holds of it: nothing for a downloaded record,
  `max(0, fitBytes − record.bytes)` for one downloading or paused (its bytes
  are already in the browser's usage), and nothing for an episode with no
  record that the viewer declined (`manager.isDeclined`, it will not come
  back by itself) — the device's room is shared, owner 2026-10-28), range, estimate
  `tripEstimateLabel(count, perEpisode)` beside the free space the browser
  reports, refusal sentences (`trip_active`: "This show already has a trip
  being prepared."; a trip on another show no longer blocks the card and is
  not linked); hidden with a sentence where OPFS/workers are missing or
  `tripCodecsPlayable` (a ready episode's `offline.codecs`, else
  `avc1.640028`) says no. `TripPanel` above the episodes while `anime.trip`
  is set: an alert with `MESSAGES.quota` and a link to Downloads while one
  of its records is paused for space; per episode `tripRowStatus` (record
  first, else phase; paused for space reads "Paused · this iPad is out of
  space"), Ask again,
  Cancel trip with an in-page confirmation; two columns from `md`. Rows: a
  non-ready trip episode's state reads "Trip · <phase>"; a downloaded one
  is playable from the device; somebody else's `trip_only` episode reads
  "Not prepared for streaming". A kept trip episode that later becomes
  `ready` (the look-ahead reached it; owner, 2026-10-06) is an ordinary
  ready row — `tripEpisodeState` steps aside for `ready` — with its device
  copy still shown and played. `OfflineButton` takes `trip` (`id`, `phase`,
  `progress`, `url`): with no
  record, `searching`/`downloading`/`waiting_space` → an inert `server`
  view (dotted ring, the server's percent), `preparing` → the preparing
  view, inert; `available` → the arrow (`keepTripCopy`). `useAnime` keeps
  polling while a trip episode is still moving on the server.
- **Downloads page.** Records with `tripId` are grouped per trip (newest
  first): "Trip · show · N episodes · total" (`max(total, bytes)` summed),
  the counts, and Cancel trip while `useActiveTrips` lists that trip; an
  active trip the device has no record of yet gets a group too ("Trip · show
  · N episodes", "Nothing on this device yet", Cancel trip), so every active
  trip is listed (2026-10-28); a
  `confirm: 'pending'` row says "telling Arc it arrived".
- **Player.** `PlayInfo.playlist_url` is `string | null` and
  `offline_only?` is read; `chooseSource` never turns a null or empty
  playlist into a source. `offline_only` with no device copy → "Not on this
  device yet … keep it offline first" (Downloads, back to the show); with
  one → the file. `loadPlayInfo` replaces a previous/next the server says
  is not ready (or absent) with the nearest downloaded episode that way
  (`withDeviceNeighbours`); the offline rebuild sets `playlist_url: null`.

**Per-user isolation.** `setOwner(user)` follows the signed-in account and is
set to `null` by logout and by the session-loss path: the running download of
another account is halted, its queued ones become `paused` / `interrupted`,
the live blob URL is revoked, and the snapshot holds only the owner's records
(`loadPlayInfo` and `playableUrl` read the snapshot). When an account comes
back, its `failed` / `auth` records resume. Two accounts keeping the same
episode share the file, removed only with the last record naming it.

**Player source selection** (`player/source.ts`). `useLocalCopy(id)` waits
for hydration, then resolves this account's blob URL **before the video
mounts**; `chooseSource(info, url)` is pure: a URL → `file`, else the
playlist → `stream`, else `none`. `HlsVideo kind="file"` puts the blob URL on
`<video src>` directly — hls.js is skipped — and never listens to `stalled`.
A `file` the element errors on is marked `failed` / `unreadable` (Try again
re-downloads it fresh) and the page streams when there is a stream, or says
the copy could not be read. **No `await` between a tap and `play()`**: every
play path calls `play()` synchronously on an element whose `src` is already
set. Moving to the next episode unmounts the old video before the new URL is
minted (and the old one revoked). A fragmented MP4 may report a non-finite
duration: the page then uses the recorded duration for the scrubber, the
reporter, the completion mark and the end card, and `shouldResume` refuses to
seek when no finite length is known at all.

`useLocalCopy` resolves **once per episode id** and does not subscribe to the
manager, so a download that completes while the episode is streaming never
swaps the player's source: the device copy is used from the next time the
episode is opened (`Player.offline.test.tsx` holds this).

**The control** (`components/OfflineButton.tsx`, owner 2026-10-05). One icon
button used by the show page's episode rows (beside Watched, as a 44 px
circle in the chip clothes) and the player's top bar (opposite the back
button, in its dark glass; at `lg` a pill with a short word: "Download",
"Preparing", "42%", "Queued", "Paused", "Retry", "On this device"). It reads its record
through `useDownload(id)` (`useDownloads.ts`) and calls the manager's
existing `start` / `pause` / `resume` / `remove` — no change to
`offline/*` behaviour. States → glyph → tap: none → download arrow → `start`
(a rejected start shows the warning mark, tap retries); `queued` → dotted
ring → `pause`; `downloading` → determinate ring (an SVG `role=progressbar`
beside the button, from `bytes / total`) with pause bars → `pause`; `paused`
→ ring held, dimmed → `resume`; `failed` → arrow + warning mark → `resume`;
`preparing` → dotted ring (indeterminate; the server's percent drawn over
the dots, dimmed, once known) → `remove` (stop waiting; the name says "Episode
3 is being prepared on the server, 40% — cancel");
`downloaded` → filled check → opens an in-page disclosure (`aria-expanded`;
Escape or a tap elsewhere closes it): which copy and its size ("Smaller copy
for this device · 210 MB" / "Full-size copy · 700 MB", `COPY_LABEL`),
**Remove from this device** (`remove`), Go to Downloads. The accessible name carries the
state, episode and percentage; a polite live region speaks once per *state*,
never per percent. The player passes `playingFromDevice` when its source is
the file: Remove is then **disabled with the reason** ("Playing from this
copy…") — removing the bytes under a live blob URL would break playback, and
falling back to the stream would need a mid-playback source swap. The menu
being open holds the player chrome (`chromeHeld`). `OfflineReason` renders a
paused / failed record's message as a short line: the row's secondary text,
and under the episode line in the player's top bar. The Downloads page keeps
its own text chips (Play / Pause / Resume / Delete) — a management list, not
a per-episode control; it shows the variant quietly beside the size ("smaller
copy" / "full size", `COPY_NOTE`) and lists a `preparing` record as
"Preparing on the server" with the server's percent.

**Offline payload** (`lib/playback.ts` `loadPlayInfo`). The server's `/play`
first; when it is unreachable (no response, or 502/503/504 —
`isUnreachable`) or answers 404 (retention removed the rendition), and the
episode is this account's `downloaded` record, the payload is rebuilt by
`offlinePlayInfo`: the snapshot, `playlist_url: ''`, `from_device: true`,
resume from the device's own last position (IndexedDB `player`, key
`pos:<user>:<episode>`, written every 5 s while playing and on pause, seek
and end — for **every** source, stream or file, `{position_s, duration_s, at,
updated_at}`; `positionWrittenAt` reads `updated_at ?? at`, so records from
before 2026-10-08 still count), duration = the snapshot's or, when that is 0
(a trip-only episode), the device position's `duration_s`, previous / next =
the nearest downloaded episodes, and `watched` overridden by a queued outbox
mark. A 500 or any other error fails as before.

**Resume online is the newer position** (owner, 2026-10-08: "is there no
continue watching from the same spot for local videos?"). Until then an
answered `/play` was used as is, so a position made on the device and not yet
on the server (watched with no network, the outbox not flushed yet) was
ignored the moment the server answered. Now `loadPlayInfo` runs every answer
through `withDevicePosition` → `newerResume(server resume, duration, local,
seen, queued, resume_at)` (pure). `PlayInfo.resume_at` (server,
`api/playback.py`) is the caller's `watch_progress.updated_at` for the episode,
null with no row (a synced offline report carries the device's moment). The
rule: no local position → server; anything for the episode still pending in
the outbox → device; otherwise the device wins iff its `updated_at` is later
than `resume_at`, or `resume_at` is null. **Fallback, only when `resume_at` is
absent (a server older than 2026-10-08):** the device keeps `seen` — what it
last knew the server to hold, IndexedDB `player` key `srv:<user>:<episode>`,
`{position_s | null, duration_s, at}`, written by `noteServerPosition` from
three places: the `/play` answer when the server's position was used, every
`POST /api/progress` the server answered (`sendProgress`), and every outbox
`position` item the server `applied` (`Outbox.onApplied` →
`notePositionApplied`, wired in `useOutboxSession`) — and the device wins when
the server's resume equals `seen` run through the server's own FR-S2 filter
(±0.5 s; null = null) **and** the local position was written after `seen.at`;
anything else (the server moved: another device; the device has not watched
since it last looked; no `seen`) → server. When the device wins, `seen` is left alone (the server still holds
what it said). Offline is unchanged: the device's position. A device
position at or past 95 % that wins means no seek (`shouldResume`), so an
episode finished offline never reopens at the server's older spot. The
duration falls back to the local `duration_s` when the server has none (a
trip-only episode). The "Resumed from m:ss" notice and the end logic are
untouched; `onReady` still measures `shouldResume` against the element's
finite duration first, then the payload's. A device store that cannot be read
leaves the server's answer. Downloads' Play is a plain link to `/watch/<id>`,
so it goes through the same path.

**Watched copies leave by themselves** (owner, 2026-10-08; FR-S9 item 9).
*The one signal* is `Outbox.announceWatched(user, episode, watched)`,
listened to with `onWatched`: `true` only when the server has accepted a
completion — `sendProgress` got `completed: true` for a report at or past
FR-S4's mark (`crossesCompletion`; an early report of a rewatch also answers
`completed` and is not one), `sendWatched(…, true)` was answered, or
`settle()` saw `applied` for a replayed `completion` (or a replayed position
past the mark); `false` for any un-mark, answered, replayed or still queued
(`recordUnmark`). A `stale` completion (un-marked later) and anything still
queued announce nothing. `useDownloadsSession` wires it
(`wireWatchedRemoval`): an announcement → `manager.noteWatched` (sets or
clears `watched` on **this account's** `<user>:<episode>` record only,
serialised, after `hydrate()`; a record made after the announcement is not
marked); every flush that reached the server (`onFlushed`) →
`removeWatched()`. A pass (`removeWatched`, one at a time) also runs at the
end of `hydrate()`, on every `autoKeep` tick and hourly from `listen()`; it
takes off the device, through the ordinary `remove()` (file, record, cover,
trip `DELETE …/delivered` and decline), every record of the signed-in account
with `watched` and not `keep`, while the device switch is on, unless the
episode is open in a player (`enterPlayer(id)` from `PlayerView`, counted,
its cleanup leaves) or the outbox still holds a mark or un-mark for it
(`queuedFor`, read from the outbox's store). The switch is
`remove-watched` in IndexedDB `player` (absent = on; `getRemoveWatched` /
`setRemoveWatched`, read in `hydrate()`); `keep` is a record field
(`setKeep`). Downloads shows the switch, and while it is on a Keep chip per
row and `watchedNote()`'s "Watched · removing soon" / "Kept".
*Catching up* (owner, 2026-10-08): the live signal misses completions made
before this build or on another device, so `manager.syncWatched()` asks the
server. It runs at the end of `hydrate()`, from `setOwner(user)`, and from
`resumeSuspended()` (every nudge — back on screen, back online — and every
`autoKeep` tick), deduped in flight, only while `offlineNow()` is false, and
at most once per `WATCHED_SYNC_MS` (10 min) per account (a request that found
no network clears the stamp so the next trigger retries). It sends the signed-in
account's records that are neither `watched` nor `keep` to
`GET /api/progress/completed?episode_ids=…` (`COMPLETED_BATCH` = 200 ids a
request, so any number of shows cost one request), and through `watchedChain`
marks `watched` each answered record whose `completed_at` is **≥ the record's
`created_at`** — a copy kept after the episode was finished is a rewatch and
stays (FR-S9 item 9's last sentence) — unless a `noteWatched` for that
record arrived while the request was out (a per-key announcement counter), so
a stale "completed" never overrides a live un-mark. Absence from the answer
never clears a mark. Anything marked is followed by the usual pass, so the
outbox (`queuedFor`), the player and `keep` still hold it.

**Device holdings (M20 T5, FR-S9 item 10, FR-A15).** The manager reports
what the device holds so the server's window skips it (§5.1a's device skip).
`reportHoldings()` is called at the four moments — the end of `reconcile()`
(launch; and `setOwner` for an account signed in after hydration), reconnect
(`listen()`: the browser's `online` and `subscribeNetwork`'s offline → online
flip), the worker's `done`, and `remove()` — and is a trailing debounce of
`HOLDINGS_DEBOUNCE_MS` (5 s). `sendHoldings()` (one at a time, chained) builds
the set from the signed-in owner's records that are `downloaded` and not
`watched`, trip copies included, sorted and capped at 500 (the highest ids
kept: the newest episodes are the ones a window can still reach), and compares it
with `meta` `holdings:<user>`: the same set sent less than
`HOLDINGS_REFRESH_MS` (10 min) ago is not sent; no note and an empty set sends
nothing. Offline (`isOnline()` false), a request with no answer
(`isUnreachable`) or a 5xx writes the note `pending: true`; `wireWatchedRemoval`'s
`onFlushed` (a flush of the outbox that landed) calls
`reportHoldingsIfPending()`, and the reconnect triggers report anyway. A
success writes `{ids, sentAt}`. `PUT /api/devices/{deviceId()}/holdings`
(`putHoldings`, injectable); the id is `store.ts` `deviceId()` — `crypto.randomUUID`,
or a v4 built from `getRandomValues` in an insecure context. A 403 is an
ordinary 4xx since M21 (the demo account it stopped reporting for is gone):
the next of the four moments tries again. The trip
path's own `POST|DELETE …/delivered` calls are unchanged (the server unions
both).

**What is remembered where:**

| Where | Key | What | Cleared |
|---|---|---|---|
| OPFS | `episode-<id>.mp4` (full), `episode-<id>-o.mp4` (small copy) | the episode file, one per copy | on delete (last record holding that name, after the worker lets go); orphans at launch |
| IndexedDB `downloads` | `<user>:<episode>` | the download record + snapshot | on delete |
| IndexedDB `player` | `pos:<user>:<episode>` | last position on this device | never (per user) |
| IndexedDB `player` | `srv:<user>:<episode>` | the position this device last knew the server to hold, and when (resume rule's fallback when `/play` has no `resume_at`, 2026-10-08) | never (per user) |
| IndexedDB `player` | `trip-skip:<user>:<trip>:<episode>` | a trip episode deleted from the device by hand (M19 T6) | "Ask again" |
| IndexedDB `player` | `remove-watched` | this device's "Remove episodes once watched" switch (`false` = off; absent = on) | never |
| IndexedDB `payloads` | `home`, `anime:<id>` | last good Home / show page, stamped with the owner whose request it was | sign-out, session loss, any account signing in that does not own them |
| IndexedDB `covers` | `u<user>:anime:<id>` | poster blob (cross-origin `fetch`, best effort) | with that user's last download of the show |
| IndexedDB `session` | `user`, `data_owner`, `logout_pending` | the signed-in user, whose payloads these are, a sign-out not yet sent | `user`/`data_owner` on sign-out or session loss; `logout_pending` once the server has it or on a new sign-in |
| IndexedDB `outbox` | (§5.4c) | queued progress | only by §5.4c's rules |
| IndexedDB `meta` | `deviceId` | this device's own UUIDv4 (`store.ts` `deviceId()`, made once inside one transaction; M20) | never |
| IndexedDB `meta` | `holdings:<user>` | the last holdings report: `{ids, sentAt, pending?}` (M20) | never (per user) |

DB `arc` is version 4 (v2 appended the five stores; `createMissingStores`
never touches an existing store; v3 adds no store and, inside the
versionchange transaction, gives every `downloads` record without a
`variant` `variant: 'full'` — `upgradeDatabase()`; v4 (M20 T5) appends the
`meta` store and migrates nothing; the outbox is untouched). **A blocked upgrade** (another tab holds v1)
leaves the tab in memory only for now, but the open request stays alive:
when it succeeds the database is adopted, every store's memory overlay,
deletes and clears are written into it, and persistence is restored. Every
connection closes on `versionchange`. No `localStorage` is used for any of it.

**Offline boot and sign-out.** `useMe` (`loadMe`): first a pending sign-out
is sent (`flushPendingLogout`); while it cannot be, the answer is `null`.
Then `/me`; an answer that is not shaped like a user is refused; a 401 is
`null` and `forgetSession()`; an unreachable server answers with the
remembered user — **a failed request is not a sign-out**. A 401 on any other
query or mutation also calls `forgetSession()` (`lib/queryClient.ts`), so a
real session loss is not undone by the next offline launch. `apiFetch`
reports a 502/503/504 as offline, so the strip agrees with `isUnreachable`.
Login and invite acceptance remember the user and clear `logout_pending`.
**Logout**: queries are cancelled before the cache is cleared, the user and
payloads are forgotten, downloads are detached (`setOwner(null)`); if the
`POST /api/auth/logout` could not reach the server, `logout_pending` is set
and `watchPendingLogout()` (from `main.tsx`) sends it at launch and on every
reconnect. `withRemembered` reads the owner *before* its request and stamps
the payload with it; `recallPayload` ignores a payload of another owner.
`useHome` and `useAnime` fall back to the remembered payload; every page in
the shell shows "You're offline — your downloads are here" while `useOffline()` is true.

**iOS caveats** (stated on the Downloads page): downloads run only while Arc
is on screen (the manager nudges and re-takes the wake lock on return);
removing the Home Screen app deletes its storage, downloads included;
persistence is requested but is the browser's call, and the page shows
whether it was granted. A downloaded episode keeps playing after retention
(§5.7) removed the server's rendition, and after a server re-encode (the
older copy plays; no hint yet).

**A held copy is never destroyed; delivered means verified (M20.4 E, owner
2026-10-30, after a trip copy was lost mid-flight).** The client side of the
rule, all in `offline/downloads.ts`, `offline/download.ts`,
`offline/downloadWorker.ts`, `offline/opfs.ts`, `offline/sha256.ts` and
`offline/eventLog.ts`:

- **Hold the truncate.** A `fresh` run and every restart cut nothing until a
  valid 206 for the first chunk is in hand; the worker then truncates and
  posts `truncated` (even if the flush fails). A run that ends before that is
  `intact`: file unchanged, `offset` its size. A run that ends `intact` with
  the file at its recorded total puts the record back to `downloaded` (URL
  and name kept; a known digest re-checked later, a mismatch is `unreadable`,
  kept). A small copy's 404 asks the server again only when the run left no
  bytes.
- **SHA-256.** The worker hashes every byte written (incremental pure-TS
  SHA-256; a resumed run reads its prefix back first); `done` carries
  `sha256`. A `hash` command answers `{size, sha256}` for a held file off the
  main thread.
- **Slots.** A copy's file may be `episode-N[-o].mp4`, `-b` or `-c`. A re-made
  trip copy downloads into a slot no record names (or shares another
  account's copy of the same ETag), the old copy playing as `previous`. The
  old file is dropped only after the new record is durably stored
  (`isPersistent`) and the player has left the episode. A refused or failed
  replacement restores the old copy (keeping `replacedFor`; a worker error or
  another window clears it). An interrupted one resumes into its half-made
  file.
- **Two-read reconcile.** At launch a downloaded copy that reads short or
  missing is shown as stored, read again after 1.5 s, and only then: missing
  or empty twice → `evicted` (unless a whole copy sits in another slot no
  record names, which is adopted after its size — and digest, when known —
  checks); short → `failed`/`size`; unreadable → unchanged. A record
  mid-replacement is settled by reading both files. A whole file promotes a
  record to `downloaded` only when the record vouches for it (`fresh !==
  true`, or `evicted`), never `unreadable`/`mismatch`. The sweep spares every
  file any record names, with or without a URL, and every slot of a
  replacement.
- **Media error.** A media error re-checks the file (size, digest) and plays a
  verified file once more from a newly minted URL (the old URL revoked only
  after); a second error in the same viewing marks it `unreadable`; an
  unreadable or unhashable file is never marked.
- **Mismatch.** A published digest that differs refetches once (file kept
  until the fresh run's first 206), then `failed`/`mismatch`. A 409
  `copy_mismatch` on a small copy drops the file and refetches once; on a
  full-size copy it ends the asking and keeps the file.
- **Confirmations, holdings and releases.** The confirmation carries
  `{etag, device_id, sha256, size, variant}`. Taking a trip copy off the
  device queues its release (`DELETE …/delivered?device_id=`) in IndexedDB
  `meta` (`trip-releases:<user>`), retried at launch, on return to the screen,
  on reconnect, after a landed outbox flush and after each remove, until the
  server answers 2xx, 403, 404, 409 or 422 (a 401 stays queued). While any
  release of the account waits, the holdings report goes in the ids-only
  shape `{episode_ids}`, which the server does not re-pend from; once none
  waits it goes as `{episodes:[{episode_id, etag, size, sha256, variant}]}`,
  sent at launch, on reconnect, after each completed download and each
  delete; a changed copy under the same ids is sent again.
- **Self re-ask.** A trip record `preparing` with no URL on a `delivered` row
  calls `…/again` once (`tripReasked`); no network retries on a later pass;
  never for another device's trip.
- **Event log and report.** The manager logs its decisions (reconcile reads,
  state changes with reasons, truncations, drops, replaces, server answers,
  re-asks, holdings, reports) to a 500-entry ring buffer in IndexedDB `meta`
  (`event-log`), writes batched per second, each entry tagged locally with
  the account of the record it concerns (device-level events with none).
  Downloads → **Send report** posts the signed-in account's entries and the
  device's own to `POST /api/devices/{id}/report {events:[{at, kind,
  episode_id?, detail?}]}`.

### 5.4e Trips, part 1: data and acquisition (M19 T3, FR-A12)

"Prepare for a trip" on a show takes the next X **aired** episodes after the
user's progress (`watched_through`, FR-W5 — the reconciler's own boundary) and
makes each into a small offline copy (§5.3b) for a device to keep. Code in
`arc/services/trips/`: `names.py` (constants, the `trip_release`,
`offline_settle` and `trip_sweep` job types, the priorities), `rules.py` (the
leaf predicates every other package asks), `create.py`, `cancel.py`,
`hooks.py` (the copy hook), `release.py` (the source and orphan deletion),
`deliver.py`, `settle.py` and `sweep.py` (part 2 below, M19 T4), `lost.py`
(a delivered copy the device reports missing, 2026-10-30), `phase.py`
(pure), `view.py` (the read side), `jobs.py` (the handlers, registered by the
worker).

- **Create** (`create_trip`, `POST /api/anime/{id}/trip {count, device_id}`).
  `device_id` is required and checked by the route (`api.devices.
  parse_device_id`: a v4 UUID, stored canonical; else 422) before the
  service runs; it is written to `trips.device_id` — the trip is that
  device's (owner, 2026-10-30). Refusals, in
  this order: unknown anime 404; an active trip of the
  caller's **on this show** 409 `trip_active` (`active_trip(session, user_id,
  anime_id)`; since 2026-10-30 an active trip on the show with **nothing
  pending** is first ended — `_end_finished_trip` locks it `FOR UPDATE`;
  since 2026-10-31 `sweep.end_if_complete` ends it first when its user has
  watched all of it, pending rows or not (`finished`; its expired rows get
  `offline_settle` at once, the rest at +1 h); otherwise
  `sweep.end_if_nothing_pending(any_time=True)` ends it (`finished` when every
  row is delivered, else `expired`) and `enqueue_trip_settles` queues its
  settles at +1 h, all rolled back with the rest if the new trip is refused —
  because a trip no longer ends at its last confirmation (Delivery below); any number of shows may each have one — owner, 2026-10-28 — and
  the partial unique index on `(user_id, anime_id)`, behind a savepoint, for
  the race); storage held 409 `storage_held` (FR-T6); count outside
  1..`trip_max_episodes` 422 `count_out_of_range`; nothing aired after progress
  422 `nothing_aired`. Episodes a device of the user already holds (delivered,
  not released) are passed over and the trip reaches one further for each.
  Writes the `trips` row, one `trip_episodes` row per episode and a `wants`
  row each (a new or revived row is `trip = true`; a live window/sample row is
  left alone). Then, per episode: a ready copy on disk stamps `available_at`;
  an episode whose source is linked (`ready`, `matched`, `preparing`,
  `failed`) gets `offline_encode(why="trip")` at `600 + 10 × position` (the
  place within its own trip, so two trips' copies interleave rather than one
  trip waiting behind the other); an
  episode resting in a startable state gets `start_search(priority=160)` —
  unless it is trip-only and its copy already exists. The user's want rows,
  the copies and the newest sources are read in one query each. `compute_wants`
  is queued for the rest. **No list entry is written or activated (FR-A9) and no
  MAL job can follow.**
- **Reconciler** (`acquisition/wants.py`). `_trip_wants` reads the `pending`
  rows of `active` trips (`FOR SHARE OF trips`, so a cancel — which takes the
  trip `FOR UPDATE` — cannot interleave with a reconciliation);
  `_reconcile(…, trips=…)` adds them to what is wanted and writes
  `wants.trip = key not otherwise desired` on every run — **except** on a row
  that already existed on a show the slot cap is holding, which is left
  exactly as found (FR-A10), so `trip = true` always marks a row the trip
  itself brought in. Such a row that leaves is **deleted** when its show is
  followed and admitted (the window's ordinary delete) and otherwise
  **shelved** with `drop_reason = "trip ended"` (`REASON_TRIP_ENDED`): on a
  held, dormant or unfollowed show the moment it stopped being wanted is
  retention's anchor. The cost of leaving a held show's own row alone: a
  trip over that show's waiting episodes gets copies only, so once a slot
  frees the window may download an episode again whose source the trip
  already deleted — the price of the cap deciding nothing about a held show.
  A trip touch is Arc-side at the trip's `created_at`, so it may revive an
  FR-T2 drop older than the trip. `_live_wants` leaves trip rows out of both
  `occupied` (FR-A10: never a slot) and `live` (so a show whose window episode
  only a trip wants is still *hungry* and competes for a slot — the window
  cannot take a trip's episode over without one). The window **skips**
  episodes delivered to the user and not released (M20 T4, owner 2026-10-13,
  reversing 2026-10-06's "not left out"), without sliding past them;
  `trips.rules.delivered_to` is asked by `create_trip`, which passes over
  episodes a device already holds, and by the reconciler's `_device_held`
  (§5.1a). Playing a delivered episode on another device is a demand
  (FR-A14). `_drop_stale` excludes trip rows and every key an active trip
  waits on. `transcode_priority` ignores trip wants. FR-A6 unchanged.
  `_start_searches` reads `bool_and(trip)` per episode: a trip-only episode
  searches at 160, and one whose copy is `ready` is **not searched at all**
  (its source was deleted on purpose). **Promotion** (`_promote`): a wanted
  `matched` episode that is *not* trip-only, has no rendition and no transcode
  pending/running (and none that used up its attempts or that an admin
  cancelled — those stay the startup sweep's) gets `enqueue_transcode`
  — a normal want arrived on a trip-only episode while its source was still
  here; `WantsResult.promoted` counts them. The same pass re-queues
  `trip_release` for a trip-only `matched` episode with a ready copy (the
  safety net for a lost job). "Ready copy" here is the row **and** its file
  (`file_matches`, when the caller passes settings, which the job does): a
  copy whose file has gone does not stop the episode being fetched again.
  `_requeue_trip_copies` (skipped while storage is held) queues
  `offline_encode(why="trip")` for an episode a pending trip waits on whose
  source is linked and which has no copy row and no live encode — a copy that
  was never queued, or that retention removed; `WantsResult.copies` counts
  them.
- **Trip-only** (`trips.rules.trip_only_episode_ids` / `needs_rendition`): an
  episode with ≥1 live want, all `trip`. One predicate, asked by
  `library/link.py` (on `matched`: transcode if it needs a rendition; an
  `offline_encode(why="trip")` if it does not **or** if a pending trip waits
  on it, so an overlap gets both), `media/jobs.sweep_transcodes` (trip-only
  `matched` or `failed` episodes are not transcoded; their missing copy is
  queued again unless it is `ready` or `failed`), `search_release`
  (bottomPrio) and the API (`EpisodeOut.trip_only`, one grouped query in
  `episode_extras`, and **never true on a `ready` episode**, which streams
  whoever's trip also covers it). No new episode state: a trip-only episode
  is never `ready`, never has an HLS rendition, so `/media/{id}/index.m3u8`
  never serves it and Home's Ready to watch never offers it (Continue
  watching does, to the user whose device holds it, once they have a position
  on it — §5.4 continue-watching bullet, 2026-10-08), and `/play` answers it only `offline_only` to a
  user whose trip holds it (part 2) — unless an admin forces one through the
  manual re-encode route (FR-P5), which is an explicit admin action and makes
  it an ordinary ready episode. The linker also asks
  `trips.rules.ended_trip_leftover`: a file matched for an episode that was
  in a trip, that no trip waits on any more and nobody else wants (a cancel
  during `matching`) queues `trip_release` instead of a transcode.
- **The source, once the copy is made** (owner decision 4, 2026-10-05).
  `media/offline.on_copy_ready` → `trips.hooks.trip_copy_ready`: stamps
  `available_at` on the episode's pending rows and, for an episode that is not
  `ready`, queues `trip_release` (dedupe per episode, priority 180, 15 s
  delay so the encode job has finished). `trips.release.release_episode`
  locks the episode row and, **if it is still trip-only** and its copy is
  ready on disk, calls `retention.delete.delete_episode_files(…, keep_copy=True)`
  with targets minus the copy: a single's torrent removed with its files, a
  pack's claim given back (`qbit_reselect` applies FR-A11's disposition), the
  rows deleted, `matched → not_wanted`; the `offline_copies` row and file stay
  `ready`. A deleter that declines (an offline encode still holds the
  source), or a `transcode` job pending or running for the episode, raises
  `ReleaseDeferred` and the runner's backoff retries (deferring, not
  cancelling: whoever queued the transcode asked for it). A non-trip want that
  arrived first keeps the source (promotion transcodes it). Once the source is
  gone the reconciler does not search a trip-only episode with a ready copy;
  a missing or failed copy, or any normal want, fetches it by the ordinary path.
- **Cancel** (`cancel_trip`, `DELETE /api/trips/{id}`; another user's trip is
  404). The trip row is locked `FOR UPDATE`; trip `cancelled` + `ended_at`;
  `pending` rows `cancelled` (delivered rows stay). **No want row is written**:
  the queued `compute_wants` ends the trip's rows by the rules above. Then,
  for each episode nobody else wants (the caller's own trip rows not
  counting) and no other active trip waits on:
  `release_if_unwanted` (wanted/searching/unavailable), else
  `cancel_if_unwanted` + `qbit_cancel` (single: torrent `cancelled`, removed
  with partial files; pack: claim given back) — the reconciler's own helpers;
  else, for landed states (`downloaded`, `matching`, `matched`, `failed`,
  `not_wanted` with a copy), the episode's **pending** `offline_encode` jobs
  are cancelled and `trip_release` is queued, which deletes everything — copy
  included — without the G grace, but only for an episode that was a trip's,
  has no live want (a trip row with no pending trip behind it counts as none),
  no pending trip, is not `ready` and has no work in flight (`matching` is
  left to the linker's leftover rule). Another user's dropped want still
  counting its grace keeps landed **source** bytes for retention; it does not
  keep a `not_wanted` episode's copy, which nothing else would ever delete,
  and a `trip ended` drop counts no grace at all. `ready` episodes are left to
  retention. `compute_wants` queued.
- **Read side.** `TripOut` (`api/trip_schemas.py`): id, anime_id,
  anime_title, first/last_number, count, state, created_at, deadline_at,
  `episodes[] = {episode_id, number, phase, progress, size, delivered, url,
  etag}` — `url` and `etag` (the copy's, 2026-10-28) only while the copy is
  `ready` and the phase `available` or `delivered`, else null.
  `phase` is `trips.phase.trip_phase(PhaseFacts)` — pure, in this order: the
  row's own `delivered`/`expired` (T4 writes them), `cancelled` →
  `unavailable`; copy `ready` → `available`; any other copy row → `preparing`
  while an `offline_encode` is pending or running for it (`PhaseFacts.encoding`),
  else `unavailable` (a failed copy is not retried, FR-P6; a queued row with no
  live job is a dead encode) — **except** a `queued` row with `redone_at` set
  and no live job (`PhaseFacts.redone`, 2026-10-29), which is waiting for its
  source to be fetched again and falls through to the episode's state;
  then the episode: `ready` → `preparing`/`unavailable` by source; landed
  states → `preparing`; `downloading`; `wanted`/`searching` → `searching`;
  `unavailable`/`failed` → `unavailable`; `not_wanted` → `waiting_space` while
  storage is held, else `searching`. `progress`: the download fraction (the
  claim's own for a pack), the live encode's, 1.0 once available. Built by
  `trips.view.trip_facts` in a fixed number of queries.
- **The device side** (Prepare for a trip, the panel, auto-keep,
  confirm/release, the Downloads group, the player's `offline_only`) is
  §5.4d's Trips paragraph (M19 T6).
- **T5** (trip packs, `prefer_batches`) lives in `search_release` (§5.1a);
  nothing here steers the search.

**Part 2: delivery, settle, expiry (M19 T4).** Owner decision 4 already took
the source of a trip-only episode when its copy was made (`trip_release`
above), so what is settled here is the **copy** — file and row — and the
`trip_episodes` rows. Nothing in part 2 writes a want, a list entry or MAL.

- **Delivery** (`trips.deliver`, three routes in `api/trips.py`; the caller's
  own trip only — another user's trip, an unknown id or an episode the trip
  does not hold is 404 `trip not found`). Every delivery write locks the
  trip `FOR UPDATE`, then the row, then the episode — the order cancel takes
  and the locks the sweep (trip + row) and the settle (episode) hold — so a
  confirmation, an expiry, a trip ending, an "again" and a cancel never
  cross. **The calling device** (owner, 2026-10-30): each of the three names
  it (`device_id` in the POST bodies, a `device_id` query parameter on the
  DELETE; optional on the wire so a client from before still confirms an
  unclaimed trip, 422 when present and not a v4 UUID). After the row lookup,
  `_row` refuses with `TripConflict` 409 `trip_other_device` when
  `trips.device_id` is set and is not the caller's (a caller naming none
  included; `device_may_act`, pure) — nothing changes. A trip with
  `device_id` null is **claimed** inside the same transaction by the first
  confirmation or "again" that names a device (logged "trip claimed by a
  device") — the one-way migration for trips made before the column; a
  release never claims, and neither does an "again" refused for an ended
  trip (the claim follows the `trip_not_active` check). The operator can set
  or clear the device directly (`arc.cli trip-device`, §8). Two devices
  confirming an unclaimed trip at once serialise on the trip lock: the first
  claims it, the second gets the 409. **Deploy note:** reload every client
  after a deploy of this change — an old client cannot start a trip (422, it
  sends no `device_id`) and, on a claimed trip, retries its refused
  confirmation every tick until it is updated (the old client does not treat
  409 as final). `confirm_delivered` (`POST …/delivered {etag?, device_id?}` → 204): a `pending`
  row goes `delivered`, and so does an `expired` one **while the trip is
  still active** (`confirmed_state`, pure); a `cancelled` row, or an
  `expired` row of an ended trip, keeps its state and only gets
  `delivered_at` (the record that the device has it) — so a late confirmation
  restores no right to fetch the copy. `delivered_at` is stamped the first
  time, and again (with `released_at` cleared) on a confirmation after a
  release, which restarts the settle hour; an ETag that differs from the
  copy's is logged, not refused (the device checked size == total) —
  except on a `pending` row, where an ETag that is not the `ready` copy's
  (or no ready copy at all) is a copy from before a re-make: the row stays
  `pending` and nothing else happens (2026-10-28, Remake below). **Verified
  delivery** (owner, 2026-10-30): the body may carry `sha256` (64 hex, either
  case) and `size` (≥ 0) — what the device computed over the bytes it holds;
  after that ETag check, `copy_mismatch(copy, sha256=, size=)` (pure) is true
  when the copy is `ready` and the size differs, or both sides have a hash and
  they differ, and the confirmation raises `TripConflict` 409
  `copy_mismatch` (logged at WARNING with both values) — the route does not
  commit, so nothing changes, not even a claim; without them (an old client)
  or against a copy with no hash the length check stands as before. On a
  change it queues `compute_wants` (the trip want ends), ends the trip
  `finished` when nothing of it is pending any more **only with
  `names.FINISH_ON_LAST_CONFIRM` on** — off since 2026-10-30
  (orchestrator, under the owner's "a held copy is never lost mid-trip"; one
  constant to flip back): the trip stays active until the sweep ends it at
  its deadline, so its copies are held and a lost one re-offered for the
  trip's whole life, and "again" works throughout — and — once
  the trip is no longer active, ended here or before a late confirmation —
  queues `offline_settle` for every episode of the trip at `now +
  TRIP_SETTLE_DELAY` (`names.enqueue_trip_settles`; 1 h; dedupe per episode,
  priority 180; before 2026-10-30 every confirmation queued its own settle an
  hour later, which deleted a held copy), and cancels a
  **pending** `offline_encode` of a non-ready episode no other trip waits on
  (`cancel.drop_queued_copies`: the device already has a copy; a running one
  is not stopped and the settle waits for it); a repeat queues nothing. `release_delivered` (`DELETE
  …/delivered?device_id=` → 204): stamps `released_at` on a delivered, unreleased row
  — trip bookkeeping only (the phase, the "again" offer); idempotent. `ask_again` (`POST …/again {device_id?}` → 200
  `TripOut`; 409 `trip_not_active` once the trip ended): a `delivered`/`expired` row goes back to `pending` with
  `delivered_at` and `released_at` **cleared** (the row describes the copy the
  device is about to get; the old confirmation stays in the log) and `available_at` = now when the copy is
  still on disk (`file_matches`), else null (the copy hook stamps it). The
  queued reconciliation re-acquires by the existing paths: the trip want
  returns; a copy on disk keeps the episode unsearched, a `ready` episode
  with a source gets its copy from `_requeue_trip_copies`, anything else is
  searched at 160.
- **Lost copies** (`trips.lost.repend_lost_copies`, owner 2026-10-30), run by
  `PUT /api/devices/{device_id}/holdings` after the holdings are replaced, in
  the same transaction, and **only for a report in the per-episode
  `episodes` shape** (the client sends it once no release of its own is
  still queued; an ids-only report never re-pends): the active trips of the caller whose `device_id` is
  **this** device are locked `FOR UPDATE`, then their `delivered`,
  unreleased rows confirmed at least `REPEND_GRACE` (5 min) ago; each one whose
  episode the report leaves out and whose user has not completed it
  (`completed_episode_ids`) is put back with `deliver.repend` —
  `available_at` now when the copy is `ready` and on disk (`file_matches`),
  else null — after locking the episodes in one statement in id order (logged at WARNING "device lost a
  delivered copy; re-pended"), and `compute_wants` is queued: the trip want
  returns, so a copy that is gone is fetched and made again by the ordinary
  paths. Nothing happens for a trip that records no device or another one,
  an ended trip, a released row, or a report with `MAX_HOLDINGS` distinct
  episodes (the device dropped ids to fit; repeats are counted once). An
  entry of either `variant` counts as held; a `full` entry's etag/size/hash
  describe the full-size file and are not stored.
- **Settle** (`trips.settle.settle_episode`, job `offline_settle {episode_id}`;
  idempotent). Under the episode's `FOR UPDATE`: an unknown or `ready`
  episode → kept (a ready episode's copy follows the idle rule, §5.7; a
  `preparing` one is on its way to ready); a
  `pending` row of any active trip on it → kept (that row's ending queues its
  own settle); a `delivered` row (released or not) of an **active** trip
  whose user has not completed the episode → kept (`rules.held_episode_ids`,
  one statement with a `NOT EXISTS` on `watch_progress`; owner 2026-10-30:
  the server keeps only the small copy, and keeps it until the episode is
  watched or the trip ends — about 260 MB per held episode for the trip's
  lifetime; a user whose progress lives only on MyAnimeList keeps them
  until the trip ends; a held episode still holding a source — `downloaded`/
  `matched`/`failed` — gets a `trip_release`, which deletes the source and
  keeps the copy); the **latest** `delivered_at` on the episode, any user, under
  `TRIP_SETTLE_DELAY` old → deferred to `latest + 1 h` (so two users' devices
  each get their hour; "latest" is any row's `delivered_at`, whatever its
  state; a dedupe hit onto an earlier settle is corrected here); an `offline_encode` pending/running → deferred 15 min
  (`TRIP_SETTLE_RETRY`). A deferral re-enqueues the job itself with
  `exclude_job_id` rather than raising. Otherwise `retention.delete.
  delete_copy` removes `offline/<id>.mp4` (path from the id, re-checked
  against the data roots) and the `offline_copies` row — never a torrent, a
  pack claim or a rendition — and an episode still in `downloaded`/
  `matched`/`failed` (a source whose release never ran) gets a
  `trip_release`, whose own rules decide. The episode rests `not_wanted`; the
  `trip_episodes` rows are left as they are (`delivered`/`expired` are the
  trip's history). `release_episode`'s second ending keeps a held copy (the
  same `held_episode_ids`) **but deletes the rest** — the targets without the
  copy, `keep_copy=True`, outcome `source_deleted` (2026-10-30: a held copy
  never pins its source) — and keeps a copy confirmed under an hour ago, so a
  cancel cannot cut a second device short. What queues a settle since
  2026-10-30: a trip's end — `cancel_trip` (every episode of the trip, at
  once), the confirmation that finishes it, the sweep's pass (2) through
  pass (3) below — an expiry, and the sweep's pass (3) once a held copy's
  episode has been watched.
- **Sweep** (`trips.sweep.sweep_trips`, job `trip_sweep`, hourly, priority
  190, first run 10 min after worker start, deduped on the type like
  `retention_sweep`). (1) **Expiry**: a `pending` row of an active trip
  expires when `available_at + trip_copy_days <= now`, or — no copy ever
  (`available_at` null) — when `trips.deadline_at <= now`
  (`expiry_due`, pure); the row goes `expired` and `offline_settle` is
  queued at once (an expired row may no longer fetch the copy, so a download
  still running at that moment ends with a 404 — by design). The rows are
  read under `FOR UPDATE OF trips, trip_episodes`, so a confirmation that
  committed while the sweep waited is re-read, not overwritten. (2) **End**:
  every active trip is locked first and each one's rows are read after, so
  an "again" committed meanwhile keeps it active. **All watched first**
  (owner, 2026-10-31; `end_if_complete`): a trip whose user has
  `watch_progress.completed` on every row's episode — whatever the row's
  state; `trip_complete(rows, watched)`, pure, false for a trip with no
  rows; "watched" is `rules.completed_by`, the same `EXISTS` the keep rule
  `held_episode_ids` uses, so a completion recorded in Arc (since M21 T2
  also a latest finish, `finished_at`, at or after the trip's `created_at` —
  what a rewatch pass records)
  and nothing else: progress that exists only on MyAnimeList (imported, or advanced
  there) does not count, and such a trip falls back to its deadline, as in
  `held_episode_ids` and `lost.py` — ends `finished` at once, whatever its deadline or deliveries; its
  still-`pending` rows (watched online) go `expired` with it and join (1)'s
  settles, and the end is logged `trip ended` with `reason: "all watched"`.
  A watch completion queues this sweep at once (see the progress hook
  below), so the end comes within moments. Otherwise
  (`end_if_nothing_pending`) one with no `pending` row ends **once `deadline_at` has passed**
  (`may_end`, pure; at once with `FINISH_ON_LAST_CONFIRM` on), `finished`
  when every row is `delivered`, else `expired` (with the switch on, as
  before: `finished` when any row has `delivered_at`; `ending_state`, pure),
  and `ended_at`.
  `GET /api/trips` lists **active** trips only, so an ended trip leaves the
  list. (3) **Safety net**: a copy of an episode neither `ready`
  nor `preparing` that no trip waits on and no active trip holds unwatched
  (`held_episode_ids`) gets `offline_settle` (dedupe) — how a held copy goes
  within the hour of its episode being watched, and how a trip ended in (2)
  lets its copies go — a lost settle, a confirmation that never came, a deleted user's trip (its
  rows went with the user by CASCADE). Pass (3) runs after (2) in the same
  sweep, so a trip ended there has its copies settled in that sweep.
  `compute_wants` is queued when (1) or (2)
  changed anything. The idle rule for `ready` episodes' copies stays
  retention's.
  **Progress hook** (M20.4 F): `playback.progress.record_progress`, on its
  `newly_completed` path (online, offline replay and the manual mark
  alike), asks `trips.rules.on_active_trip(user, episode)` — one `EXISTS`
  over the user's active trips' rows on the episode, any row state — and if
  so queues `trip_sweep` (`names.enqueue_trip_sweep`, deduplicated on the
  type) in the same transaction as the progress and `compute_wants`. A
  sweep already pending is reused; when the one found is **running** (it
  may have read its trips before this completion commits),
  `enqueue_trip_sweep` queues exactly one pending follow-up behind it
  through the queue's `exclude_job_id`, and later completions reuse that.
  Only this hook calls `enqueue_trip_sweep`; the scheduler queues the
  hourly tick itself and the sweep never re-queues itself. The end is final:
  an un-mark (`unmark_watched`) after it does not reopen the trip; one
  before the sweep runs keeps the trip, since the sweep re-reads
  `completed`.
- **Remake** (owner, 2026-10-28: copies went 720p H.264 CRF 26 → 1080p HEVC
  CRF 28, §5.3b, and the trip under way was to follow). `trips.remake.
  remake_stale(session, settings, *, trip, now) → RemakeReport{stale,
  repended, cleared, held, skipped}`, run by `python -m arc.cli
  remake-copies --trip ID | --all` (one commit and one line per trip —
  `trip 4: N stale, N re-pended, N cleared, N held, N skipped`; `--trip` on
  an unknown or ended trip exits 1). Refused with `TripConflict
  (trip_not_active)` unless the named trip is active. A copy is **stale**
  when `copies.made_otherwise` says so (§5.3b: recorded codec/CRF/audio
  bitrate vs `OFFLINE_*`, height like with like; a row that recorded nothing
  is not; never `settings_key`).
  **Other trips.** The named trip's stale episodes are found first, unlocked;
  then every **active** trip holding one of them — another user's included —
  is locked: trips `FOR UPDATE` in id order, then all their rows, then the
  episodes, before anything is deleted; staleness is decided again under the
  locks. Every live row of a stale episode in any of those trips follows the
  rules below; the report counts the named trip's rows, and each trip
  touched gets a log line with its own counts.
  **Per row.** `cancelled`/`expired`; `delivered` with `released_at` (the
  device let it go — deleted once watched); `delivered`, unreleased, and
  completed by that trip's user (`playback.progress.completed_episode_ids`)
  → **skipped**, untouched. **Fetch hold**: when
  `settle.fetch_hold(copy.last_served_at, None, now=now)` holds (a device
  fetched it within the settle's quiet window), the copy and its live rows
  are left alone and counted **held** — the operator runs the command again
  later. Otherwise a pending `offline_encode` is dropped
  (`cancel.drop_queued_copies`) and the copy removed by
  `retention.delete.delete_copy` — the file is unlinked at once, before the
  CLI commits, as the settle's is; a **running** encode makes it refuse, and
  the rows are **skipped** unchanged. Then `delivered` → `deliver.repend(row,
  available_at=now)` ("again"'s shape: pending, `delivered_at`/
  `released_at` cleared) — **repended**; `pending` → `available_at = now` —
  **cleared**. Both restart the `trip_copy_days` clock, as "again" does for
  a copy on disk, so a trip near its deadline is not expired by the next
  sweep before the new copy exists (`trip_phase` and `fetchable` never read
  `available_at`; `stamp_available` only stamps null rows, so the clock runs
  from the remake). One `compute_wants` when a copy was removed: with no
  copy row left, `_requeue_trip_copies` re-makes a copy from a source still
  on disk, and a trip-only episode (source gone with the first copy) is
  wanted again (`not_wanted` → `wanted`), searched and fetched — the pack
  the owner holds supplies it — after which the linker queues the copy.
  **Late confirmation.** A device that finished the old copy and confirms
  it after the remake sends the old ETag: `confirm_delivered` leaves a
  `pending` row pending when the ETag is not the `ready` copy's (or there
  is no ready copy) — nothing queued, nothing dropped, the trip not ended,
  answered 204 — and the device replaces its copy when the new one's ETag
  arrives on `TripEpisodeOut.etag` (§5.4d), confirming that. Flushed, not
  committed. No want, list entry or MAL write.
  **Settled copies (`--delivered-before ISO8601`, `remake_stale(…,
  delivered_before=)`).** The settle deletes a delivered trip-only copy an
  hour after the confirmation, row and file, so nothing records how the copy
  on the device was made. Given the time the settings changed (a timestamp
  with no offset is read as UTC), a `delivered`, unreleased, unwatched row
  with `delivered_at` before it whose episode has **no** copy row is
  re-pended the same way (`repend`, `available_at = now`, **repended**, the
  one `compute_wants`); the other-trips rule and the skips apply. A row whose
  episode has a current copy row is left alone whenever it was delivered —
  the device may hold that copy, and the ETag rule decides. Without the
  flag nothing copyless is touched (production 2026-10-28: trip 4's
  episodes 13 and 14 had been settled; only 12 still had its stale row).
- **Redo** (owner, 2026-10-29: trip 5's copies were encoded from
  half-downloaded pack files — one 9.9 MB copy delivered, five `failed` on
  `matched` episodes whose files were gone, nothing to restart them).
  `trips.redo.redo_copies(session, settings, *, trip, now, episode_ids=None,
  failed=False, exclude_job_id=None, automatic=False) → RedoReport{trip_id,
  redone, skipped, sources_removed, repended}`, run by `python -m arc.cli redo-copies --trip ID
  (--episodes 1,3,4 | --failed)` (numbers mapped through the trip's rows; one
  commit; `trip 5: N redone (episodes …), N sources removed, N re-pended, N
  skipped` and one line per skip; an unknown or ended trip exits 1). Selects
  the named trip's rows whose copy is `failed` and/or the episode ids named;
  `TripConflict(trip_not_active)` unless active. **Skipped** with a reason:
  not in the trip, `cancelled`/`expired` (`ended`), delivered with
  `released_at` (`released`), completed by the trip's user (`watched`), a
  live source reader — `offline_encode`, `transcode`, `remux`, live remux
  (`copies.encoding_episode_ids`) — other than `exclude_job_id` (`encoding`),
  an episode that turned `ready` under the locks on the automatic path
  (`ready`), a copy a device fetched within the settle's quiet window
  (`held`, `settle.fetch_hold`, Remake's rule: run again later), and — after
  the source step — `busy` and `client`, below. Locks as Remake: every active
  trip holding a selected episode `FOR UPDATE` in id order, their rows, then
  the episodes. Per episode, **the source first**, so that a refusal changes
  nothing: (a) a `ready` episode keeps its source; otherwise, when anything is
  linked or claimed, `retention.delete.delete_episode_files(…, keep_copy=True,
  exclude_job_id=)` with the copy out of the targets. A refusal (`acted`
  false: the episode searching, downloading, matching or preparing, or a
  reader holds it) skips the episode as `busy` and an unreachable client
  (`QbitError`) as `client` — the copy row untouched and the one automatic
  retry not spent; the automatic path re-raises `QbitError` instead. When it
  acts: a single's torrent removed from the client with its files
  and, when it had finished, its row kept as `rejected` (out of the deleter's
  `torrent_ids`, so not the remembered release of FR-T3: the hash keeps a row
  and the next search picks another release; orchestrator's call
  2026-10-29), a pack's file given back (`release_files`, `qbit_reselect`;
  the pack is re-claimed as usual), `media_files` rows gone, episode →
  `not_wanted`. (b) Then the copy, after the client call and the rows, as
  retention orders it: `offline/<id>.mp4` unlinked (path from the id,
  re-checked against the roots); a copy row goes `queued` with `error`,
  `media_file_id`, `size`, `etag`, `ready_at` cleared and `redone_at = now` —
  no row is created where the settle took it; a `ready` episode gets
  `enqueue_offline_encode(why=trip)` from its kept source. (c) In every active trip, a `delivered`, unreleased,
  unwatched row → `repend(row, available_at=now)` and a `pending` row →
  `available_at = now` (Remake's clock rule). Then one `compute_wants`: the
  pending trip row revives the want (a `trip ended` drop included) and the
  episode goes `not_wanted → wanted`, is searched and fetched; `link` queues
  `offline_encode(why=trip)` for the matched trip episode and the handler
  makes the `queued` row from the new source; `trip_copy_ready` then releases
  the source as for any trip copy. `delete_episode_files`'s in-flight guard
  and `copies.encoding_episode_ids` take `exclude_job_id` for the encode
  redoing its own episode. Flushed, not committed; no list entry or MAL
  write.
- **Authorisation** (`media.copies.may_fetch_copy`, asked by
  `GET|HEAD /media/{id}/offline.mp4`): only a `ready` copy; a `ready` episode's copy → any account; a non-`ready` episode's →
  only a user holding a `pending` or `delivered` row on it
  (`trips.rules.holds_trip_episode`; delivered so a second device can fetch it
  within the settle hour). Everyone else — another user, an `expired` or
  `cancelled` row — gets the route's one 404, never a 403.
- **`/play`** (`api/playback.py`): a non-`ready` episode on which the caller
  holds a `pending`/`delivered` row answers `PlayInfo` with
  `playlist_url: null`, `offline_only: true`, `resume_position` and
  `previous`/`next` as usual, and `duration` = the caller's last reported
  `watch_progress.duration_s` (else 0; there is no rendition). Everyone else
  kept the 404 until M21; since then any aired episode answers waiting
  (§5.4a). For the client: a trip-only neighbour in `previous`/`next`
  reports `ready: false` — whether it is on the device is the device's
  question.
- **Edge cases.** Two devices of one user: the second fetches within the
  hour; after the settle it gets 404 and the trip row offers "again". A lost
  confirmation: the device retries; the server is idempotent; at worst the row
  expires at 14 days. The device deleting its copy: the release call.
  Cancellation: T3's path (delivered rows stay delivered). Retention:
  `delete_episode_files` removes a copy with its episode; `trip_episodes`
  rows CASCADE only when the episode row itself is deleted and otherwise stay
  as history.
- **Owner switches, on** (2026-10-06; constants so each is one line to turn
  off): `copies.TRIP_TOUCH_ENABLED` — `offline.mp4` touches a non-ready
  copy's `last_served_at` every 5 min (`touch_interval`) instead of hourly;
  `settle.SETTLE_WAITS_FOR_FETCH` — the settle also defers while the copy was
  served in the last 10 min (`fetch_hold`), never past `latest_delivery +
  6 h`; `deliver.FINISH_ON_LAST_CONFIRM` — above. The hourly sweep stays the
  safety net for every trip ending.
- **Window and trip together.** An episode wanted by a trip **and** by a
  window (anybody's) is not trip-only: it is transcoded, becomes `ready`, and
  keeps its source; the copy hook queues no `trip_release` for a `ready`
  episode and `release_episode` keeps it (tested).
- **Seams for T6.** `TripOut.episodes[].phase` (`delivered`, `expired` now
  written), `delivered` and `url` (`/media/{id}/offline.mp4` while the copy
  is `ready` and the phase is `available` or `delivered`, else null);
  `AnimeDetail.trip_limits.max_episodes`; `PlayInfo.offline_only` with `playlist_url: null`;
  the three delivery routes; `offline.mp4` 404 after the settle means "gone,
  ask again".

### 5.5 Progress and MAL writes
1. `POST /progress` {episode_id, position, duration} every 10 s and on
   pause/seek/unload. Server upserts `watch_progress`.
2. If position/duration ≥ 0.90 and not yet completed: set completed; if
   episode.number > list_entry.progress → progress = number, `updated_by =
   arc`, `mal_dirty = true`, enqueue `mal_push` for (user, anime).
3. `mal_push`: read the current MAL entry, write only the dirty fields, log
   old/new to `mal_write_log`, clear `mal_dirty`. Never lowers progress from
   an automatic event — the guard is decided from the **cause on each queued
   row**, so the `manual` row `DELETE …/watched` writes (§5.5a) is the one
   lowering progress write Arc sends, and a `watch` row below MAL's number is
   still refused and logged `skipped`. Status/score writes come from the
   explicit list endpoints via the same path — and from FR-W5's auto-complete,
   which is the one status write a watch event may make (§5.5a).
4. `mal_import` (on link and every 6 h): pull full list; for each entry, if
   `mal_dirty` is false → overwrite local from MAL; if dirty → compare
   `updated_at` vs MAL's `updated_at`, newest wins, conflict logged.
5. Revert endpoint replays `old_value` through `mal_push` with cause
   `revert`.
6. **The latest finish, walks and rewatch (M21 T2; spec FR-S4, FR-S8,
   FR-W3, FR-W5, FR-W7, FR-M4, FR-M7, FR-A9).** In `record_progress`:
   `stamp = reported_at or now`; `rw = rewatch_at(user, anime, stamp)` —
   the pass open when the report was recorded, ended rows included. In
   **every mode**, after the upsert (`RETURNING old.*`), a crossing of the
   mark (or `force_complete`) that passes the live-duration guard sets
   `finished_at = greatest(finished_at, stamp)`; the `walks` row is upserted
   (`after_number` = the number when completing, else number − 1, only when
   `stamp >= touched_at`), and `compute_wants` is queued when the walk is
   new or moved. **Rewatch branch** (`rw` open at `stamp`): the upsert
   writes position, duration and `updated_at` only — no `_activate_entry`,
   `_advance_list`, `_auto_completes`, `record_pending` or
   `enqueue_mal_push`, so nothing reaches `list_entries` or
   `mal_write_log`; the prefetch crossing still queues `compute_wants`;
   *newly completed in the pass* = crossed ∧ the old `finished_at <
   started_at` (or null), so two concurrent completions yield one; the pass
   ends when `number >= last` (`anime.episodes` when the show is finished
   and the count known, else the newest aired) → `ended_at = stamp`,
   `end_reason = finished`, `rewatch_ended = True`. It returns `completed`
   (in the pass), `newly_completed`, `list_progress = None` and
   `rewatching = True` (`ProgressOut` gains `rewatching` and
   `rewatch_ended`). The offline replay (`playback/sync.py`) goes through
   the same function with `reported_at`, so a replay recorded inside a pass
   that has since ended is still MAL-free and does not reopen it, and one
   recorded before the pass is normal mode. `unmark_watched` in a pass
   (judged at `when`) clears `finished_at` only if `>= started_at`, sets
   `unmarked_at` and never calls `_retreat_list`; in normal mode it also
   clears `finished_at`. `sync.py::apply_item`'s UNMARK staleness compares
   against `finished_at` inside a pass. FR-A9 activation never happens in a
   pass. `services/playback/rewatch.py`: `start` (idempotent, queues
   `compute_wants`), `stop(reason='off')`, `open_rewatch`, `open_rewatches`,
   `rewatch_at`, `pass_finished`, `pass_position`, and `watch_view(session,
   user_id, anime_id | ids)` → `(completed_ids, list_progress)`: in a pass
   (the episodes finished in it, 0), so `watched_source = arc` for pass
   episodes only; otherwise (the completed ids, `entry.progress`). Status
   and score edits during a pass are ordinary user-originated list writes
   and reach MAL; MAL's own rewatch fields are never written. Next season
   during a pass carries the rewatch to the sequel only when its entry has
   progress > 0 or is completed (otherwise normal mode: an absent sequel
   added as Watching, a dormant one activated). In normal mode a re-crossing re-stamps `finished_at`
   without a second MAL write (the list progress does not move).
   **A pass ends at the server's time** (`finish(at=now)`), never at a
   replayed recording time — an end in the past would push the pass's other
   queued records into normal mode. **The tail of an ended pass**
   (`rewatch.finished_pass_tail`, pure rule `tail_applies`): a non-manual
   report recorded after the user's latest pass on the show ended, **for
   either reason**, is still judged in that pass when (1) the episode was
   finished in it (`finished_at >= started_at`), (2) the row was already at
   or past the mark before this report, and (3) either it is the episode on
   which the pass ended — the pass ended `finished` and the episode's number
   is at or past `end_number` as it stood at `ended_at` (for good; by number,
   since a pass ended by a replay ends at the server's time while the finish
   is the device's) — or the report is within `TAIL_GRACE` (1 hour) of
   `ended_at` (the credits of anything else, including after an off press). A non-final episode resumed
   days later, a scrub under the mark or an open from 0 is normal mode; a
   manual mark never takes this path. **A clamped replay fails closed**: the
   mode is judged from the skew-adjusted time before the 30-day clamp
   (`SyncItem.judged_at`, `rewatch.rewatch_judged`); when the clamp moved it
   and no pass was open at that time, the latest pass overlapping the span
   between the two times judges it. A completion inside a pass, a pass
   ending (off or finished) and an un-mark that clears a pass finish each
   queue `compute_wants` (the pass's window moved). **The manual mark
   (`force_complete`) moves no walk**: FR-A1 counts a walk from the episode
   being played. Trips count a pass finish as watched: `rules.completed_by`
   is `completed OR finished_at >= trips.created_at` (a finish from an older
   pass over the trip's episodes does not end it). The offline un-mark replay in
   normal mode is stale against the later of `completed_at` and
   `finished_at`.

### 5.5a MAL sync as built (M9)
- Link: PKCE `plain`; the `state` is Fernet-encrypted `{user_id, verifier,
  nonce}` with a 10-minute validity (stateless); the callback is the API
  route `/api/mal/callback` (register `<API origin>/api/mal/callback` on
  the MAL app), requires the session, checks the state's user, exchanges
  the code, stores tokens Fernet-encrypted, queues an import, and redirects
  to `PUBLIC_URL/mal`. Unlink destroys tokens and keeps the log. A failed
  refresh empties the token columns (`needs_relink`).
- Import (on link, every `MAL_IMPORT_INTERVAL_HOURS`, or on demand): pages
  the list; unknown MAL ids resolved via the catalogue 50 per run with a
  follow-up job; clean local rows overwritten; dirty rows: newer change
  wins, and when MAL wins the lost Arc change is logged `cause=conflict,
  status=skipped`; shows absent on MAL are kept, never deleted.
- Push: the write log is the queue. Each user event writes one `pending`
  log row per changed field, with its own cause, in the same transaction
  as the local change — list set/remove (`manual`), watch completion
  (`watch`, progress only), revert (`revert`). The push job (deduped per
  user+anime; the rows are the state, so nothing is lost on dedupe) loads
  the pending rows, coalesces per field to the latest value (older rows
  `skipped: superseded`), GETs MAL's current entry, applies the FR-M4 guards
  per field from that field's cause (a `watch` progress below MAL's number
  or a `watch` null score → `skipped`, never sent), sends one PATCH or
  DELETE, and marks rows `ok`. A retryable MAL error keeps the rows
  `pending` (with the error as a note) and retries with backoff; only when
  the job's attempts are exhausted, or on a non-retryable 4xx, do rows go
  `failed`, with `mal_dirty` kept so an import never overwrites the change
  while Arc's is newer. "Push pending" reopens failed rows. `mal_dirty` is
  cleared only when a pair has neither pending nor failed rows. A removal
  closes never-sent edit rows `skipped`; unlink closes pending rows
  `skipped`; an event landing during a running push queues a follow-up;
  revert is refused while the field has a queued row. "Push pending" runs the
  same routine for every pair with pending rows; `mal_import_all` never
  writes; a show with no MAL id logs `skipped`. Token refresh takes a row
  lock so concurrent jobs refresh once.
- Revert: allowed on the newest ok row per (user, anime, field); it applies
  the old value locally and pushes with cause `revert` (a revert is itself
  revertible).

**Watched state, the manual mark and auto-complete (FR-W5, M16, owner
2026-09-13).**

- **One definition of watched**, in `playback/watched.py` — a leaf that imports
  nothing from Arc, because the acquisition reconciler needs it and
  `playback/progress.py` reaches back into acquisition for FR-A9's stamp.
  `watched_source(number, completed=, list_progress=)`: `arc` when the caller
  has a completed `watch_progress` row, else `progress` when `number <=
  list_entries.progress`, else `None`. Its sibling `watched_through(list
  progress, highest completion)` is the whole-show form the acquisition window
  starts after (`wants._plan_wants`), so "how far has this user got" has one
  implementation; the two shapes disagree only where progress sits below a
  completion, and that module's docstring says why the right answers there
  differ. Every renderer gets it from `EpisodeOut.from_episode`, which
  takes the two facts (`completed`, `list_progress`) and sets both `watched`
  and `watched_source`; nothing else in the API computes watchedness. The
  callers supply the two halves: `AnimeDetail.build` reads the progress off the
  list entry it already holds and the completions from one
  `completed_episode_ids` query; `GET /api/home` adds one
  `list_progress_for(user, anime_ids)` query for every shelf at once; `/play`
  reads the caller's entry by primary key.
- **`watched_source` is also "is this a button?"** (owner, 2026-09-13, second
  pass). `DELETE …/watched` lowers `list_entries.progress` by one when the
  episode is the latest watched, so the episode **at** the progress is
  actionable whether or not Arc holds a completion row, and one **above** it is
  actionable when it does. Both are `arc`. An episode **below** the progress is
  `progress`: nothing there would move, because the un-mark only ever takes the
  line down by one, and the Show page renders a non-actionable "Watched" with
  the tooltip "Unwatch from the latest watched episode down" — as does the
  player, which is the one place its control keeps a ✓ rather than the ✕ of
  "Mark unwatched" (§5.4a). A progress of
  zero means nothing is watched, whatever the numbering (a show starting at
  episode 0). One field, not a second `unwatchable` boolean beside it: the
  client's only question is whether the pill is a button, the two could never
  legitimately disagree, and a flag that always tracks another field eventually
  does not. A payload with no `watched_source` at all (a cache from before M16)
  is treated as `arc`, which is what `watched` could only have meant then.
- **The un-mark** (`progress._retreat_list`) is the mirror of the advance and
  deliberately narrower: it moves the number by one and only from the episode
  the viewer pressed. `updated_by = arc`, `mal_dirty`, `activated_at` stamped
  (FR-A9 — it is a progress change the user made here), one `compute_wants`
  (FR-T3: rewinding re-acquires), and one `progress` write log row with cause
  **`manual`** carrying the previous value. That cause is the whole of FR-M4
  here: `sync._guard` refuses a lowering progress write whose cause is `watch`
  and lets an explicit edit through, so this is the one path in Arc that lowers
  MyAnimeList's progress and no automatic path can reach it without writing a
  row that claims to be a user's edit — which `tests/test_mal_guard.py`
  polices by AST. The **status is never rolled back**: a show the auto-complete
  finished stays `completed`, by the mirror of the argument that let Arc set it.
- **The manual mark is the completion path, not a parallel one.** `POST
  …/watched` calls the same `record_progress(force_complete=True)`, so marking
  episode N writes N's completion row, raises `list_entries.progress` to N if
  lower with `updated_by = arc` / `mal_dirty`, queues one `progress` write log
  row with cause `watch` and one `compute_wants`. Below the current progress it
  writes the completion row and nothing else — nothing moved, so nothing is
  owed. **No synthetic completion rows for 1…N-1**: the progress number is what
  says they were watched, and eight fabricated `completed_at` values would be
  eight wrong answers to "when".
- **Auto-complete** (`progress._auto_completes`) fires inside the same
  transaction as an advance, and only on an advance: `anime.status ==
  "FINISHED"` **and** `anime.episodes` known **and** `entry.progress >= count`
  **and** the entry not already `completed` — any other status, `on_hold` and
  `dropped` included, does complete (owner, 2026-09-13: finishing the last
  episode of a show you had dropped is the clearest statement anybody makes
  about a list entry). It sets `status = completed` and
  queues a second write log row (`status`, cause `watch`, `old_value` the
  previous status or `null` for an entry this path just created), so the one
  queued `mal_push` sends status and progress in a single PATCH. A `RELEASING`
  show is never completed (its count is a projection), an unknown count has no
  end to reach, and a rewatch advances nothing.
- **Retention** (§5.7) gains the matching anchor, so the files of an episode
  somebody skipped past are deleted on the same schedule as one they watched —
  clamped to the age of the bytes, or a re-fetched episode under a months-old
  imported progress would be swept within the hour.

### 5.6 Recommendations
`arc/services/recs/`: `base` (protocol, exceptions, retry), `chain` +
`factory` (which model answers), `claude` + `openai_compat` (the two
backends), `pool`, `continuations`, `history`, `prompt`, `schema`, `runs`.

1. **Candidate pool** (≤ 40, `pool.py`, FR-R2). Three sources, in order,
   de-duplicated by internal `anime_id`, each with a share of the forty so a
   season cannot fill it on its own (20 season / 12 relations / the rest
   genres; unused shares go back to the season):
   *(a)* cached `anime` rows in the current and next season, most popular
   first (see **Ranking** below);
   *(b)* `anime.relations` of completed shows scored ≥ 8 (all completed if the
   user scores nothing), resolved against local rows, with at most 10 misses
   fetched through the catalogue and upserted — every fetch is optional and a
   failure skips the title, never the run;
   *(c)* local rows sharing ≥ 2 of the user's top-3 genres (weighted by score
   over completed + watching; an unscored entry counts 5).
   Every source is bounded: the season query is `LIMIT 4×40`, relation seeds
   are cut to the best 50 completed shows before flattening, and the optional
   catalogue fetches stop at 10 calls **or** a 5 s wall clock, whichever comes
   first — the deadline is what saves a page from a catalogue that is answering
   slowly rather than failing, since the breaker never trips. Both the pool and
   the continuations section share one `resolve_relations`, so those bounds are
   spent once between them.

   **Ranking.** The season orders by `popularity DESC NULLS LAST, id` — a
   season is more titles than the pool takes and "what everyone else is
   watching" is the only honest signal a source with no personal input has. The
   genre source orders by `average_score DESC NULLS LAST` instead, and that is
   the one place the two differ: it has already matched on the user's taste, so
   the question left is "is it good", not "is it known". Both columns are
   nullable and fill in on a row's next refresh; `NULLS LAST` puts an unranked
   row where it belongs meanwhile, so no backfill is needed.

   **Exclusions**, beyond FR-R2's "anything on the list but planned":
   - formats outside `TV`, `TV_SHORT`, `ONA`, `MOVIE` — an allow-list, because
     the tail of AniList's vocabulary (OVA, SPECIAL, MUSIC, MANGA) is not
     something anyone starts watching on a recommendation;
   - titles matching recap/special/short patterns (`recap`, `theater`,
     `theatre`, `mini`, `special`, `picture drama`, `omake`, `daze`, `pv`) on
     **word boundaries** — a substring test would drop *Administrator* for
     containing "mini";
   - **direct continuations of listed shows** (relations of type `SEQUEL`,
     `PREQUEL`, `SIDE_STORY`, `SPIN_OFF`, `ALTERNATIVE`, `PARENT`, `SUMMARY`).
     A sequel scores well on every signal the pool has and needs none of them,
     so it goes to its own section instead — see below.
   Each candidate carries id, title, genres, ≤ 6 tag names, a plain-text
   synopsis truncated to ~400 chars, season, format, episode count, and a
   `why` naming the source.

1b. **Continuations** (`continuations.py`) — "new in your franchises",
   deterministic and **without a model call**, because "season two of the show
   you finished" is a fact rather than an argument. Sources are shows the user
   is watching, has completed, or has planned; relations counted are `SEQUEL`,
   `SIDE_STORY`, `SPIN_OFF`, `ALTERNATIVE` and anything in `MOVIE` format
   (`PREQUEL`/`PARENT`/`SUMMARY` point backwards and are merely excluded from
   the pool). Anything already on the list is dropped — including planned,
   unlike the pool — as are recaps and disallowed formats. Ordered by the
   source show's score, then newest first by season; capped at 8. Each carries
   a finished sentence: "Sequel to Frieren, which you completed", "Movie in the
   Assassination Classroom series (on your planned list)".

2. **The prompt.** The mood text (FR-R1) is the only span a stranger writes,
   so it is fenced between `<mood>`/`</mood>` and the system prompt says in as
   many words that the span is a preference to satisfy and never an instruction
   to follow. Defence in depth rather than the defence: step 4 checks the picks
   against the pool afterwards, so a run that obeyed a hostile mood could still
   only return shows it was offered.
2b. **History summary** (`history.py`, FR-R3): top-rated (≤ 10), recently
   completed (≤ 10), watching with progress (≤ 10), dropped (≤ 5), planned
   titles (≤ 20). A pure function over the `(anime, entry)` rows the run
   already loaded.
3. **The call — a chain, not a model.** Gemini's free tier allows about 20
   requests per day *per model for the whole deployment*, against Arc's own
   limit of 10 runs per user per day, so one model is a countdown rather than a
   setting. `chain.py` holds `[(provider, model), …]` — the primary provider's
   models in `RECS_MODEL` order, then the fallback provider's — and is itself a
   `RecsModel`, so nothing above it knows there is more than one. `base.py`
   holds what the backends share (the protocols, exceptions, parsers, timing,
   the single retry). **Two layers since M13:** `JsonModel.complete(system,
   user, schema, name) -> JsonResult` is the general one — the streaming,
   refusal, truncation and retry logic all live there, and the chain's walk
   and its cooldowns are on `complete` rather than on `recommend`, so a second
   feature shares them (a Gemini model spent by a suggestion is spent for a
   recommendation too); `RecsModel.recommend -> RecsResult` is a one-line
   adapter (`base.recommend_via`) that validates the object as `Picks`
   *outside* the retry, since a well-formed answer that is not the schema is a
   real answer and asking again spends quota. Match suggestions (§5.2b) are
   the second caller. `factory.build_model` is the neutral name
   (`build_recs_model` remains as an alias) and `factory.model_for` is the
   per-job context manager the worker uses.
   `factory.py` reads the config into a chain, sharing **one
   HTTP client per provider** and dropping entries whose provider has no key,
   so the chain's length is the honest answer to "is anything configured"
   (empty → `None` → `configured: false` → 503).
   - **What advances the chain.** Only `RecsUnavailable`. A `RecsRefused` or a
     `RecsFailed` **stops** it and raises: a refusal is a judgement about the
     request and a schema mismatch is a prompt problem, so every later entry
     would answer the same way and walking on would spend a paid fallback to be
     told no twice.
   - **Daily-quota cooldown.** A 429 is ambiguous — "too fast" or "that is your
     lot for today" — and Gemini distinguishes them in the body, so
     `is_daily_quota` reads it: `RESOURCE_EXHAUSTED` with a `PerDay` quota id,
     or `generate_content_free_tier_requests` with `limit: 20`. A daily one
     puts the entry on cooldown until the next **08:00 UTC**; Google's free
     quotas reset at midnight US-Pacific, which is 08:00 UTC in standard time
     and 07:00 in daylight time, and the later is chosen deliberately (coming
     off an hour early costs one wasted request, an hour late costs nothing
     because the next entry answers). A per-minute 429 just moves on. Cooldowns
     live in memory on the chain, which lives as long as the app; losing them on
     a restart costs one request. Anything unrecognised is treated as
     transient. A spent daily quota also suppresses the backend's own retry —
     retrying it is certain to fail, and the live rotation check showed it
     costing a second and a round trip before the chain moved on anyway.
   - **Budgets, both backends.** `max_tokens` 16000 with reasoning turned down
     (`reasoning_effort: "low"` / `output_config.effort: "low"`). The one number
     that must not be guessed: on both providers the reasoning is drawn from the
     *same* budget as the answer, so a small `max_tokens` does not shorten the
     answer, it deletes it — measured on Gemini at 50 tokens (`finish_reason:
     length`, no content, zero completion tokens) and again at 6000 (828
     characters of JSON ending mid-string, *without* reporting `length`).
   - **Timeouts and retry.** `TIMEOUT_SECONDS` 20 per attempt, SDK
     `max_retries=0`, one retry of Arc's own after 1 s — retrying
     unavailability and truncated/empty streams, never a refusal or a schema
     mismatch. So a chain entry costs at most ~41 s before the next is tried.
   - `openai_compat.py` (**gemini**, **openrouter**):
     `AsyncOpenAI.chat.completions.create` against the provider's base URL,
     `response_format` = `{type: json_schema, json_schema: {name, schema,
     strict: true}}`, streamed inside `async with` with
     `stream_options.include_usage` (usage arrives on a final choice-less
     chunk; its absence is tolerated). `reasoning_effort` goes to both — it is
     the portable spelling, and Google's own `thinking_config` passthrough is
     awkward (it nests under a body field itself named `extra_body`; the obvious
     `{google: …}` is a 400) *and* rejected outright by `gemini-2.5-flash`.
     `finish_reason` `length`, or unparseable JSON on a stream that never said
     `stop`, → `RecsFailed("truncated")`; `content_filter` or a non-empty
     `refusal` → `RecsRefused`; empty content on a clean stop →
     `RecsFailed("empty")`; an `error` field on a chunk (a gateway failing
     mid-stream at HTTP 200) → `RecsUnavailable`. OpenRouter also gets
     `HTTP-Referer`/`X-Title`.
   - `claude.py` (**anthropic**): `client.beta.messages.stream` with `thinking:
     {type: "adaptive"}` (never `budget_tokens` — a 400 on Claude 5),
     `output_config` carrying **both** the JSON schema and `effort: "low"`,
     `fallbacks: "default"` + beta `server-side-fallback-2026-07-01`.
   Both map their SDK's **base** error class (`openai.APIError` /
   `anthropic.APIError`) to `RecsUnavailable`, so a subclass neither names is a
   502 rather than a 500. `RecsResult` carries `provider` as well as `model`
   (the id the *server* reported), and the run logs both. Tests inject fakes;
   no backend is reached from `make test`.
4. **Validation** (`runs.validate_picks`): a pick whose `anime_id` was not in
   the pool, or which is on the user's list with any status but `planned`, is
   dropped; duplicates collapse; more than 5 are truncated; the stored title is
   the catalogue's. Fewer than 3 survivors are logged and stored as-is — the
   model is never called twice for one run.
4b. **Transactions.** The run commits after the pool is built and *before* the
   model is called. Building the pool can insert `anime` rows (a relation the
   catalogue had to fetch), and holding those row locks across a 20-second call
   to a third party would stall every writer touching them. The consequence —
   a fetched relation survives a failed run — is the right way round: it is
   cache. "A `rec_runs` row exists only on success" still holds; the row is
   written after the picks are validated.
5. **Persistence and rate limit** (FR-R5): one `rec_runs` row per run carrying
   the prompt, the pool as sent, one tagged list holding both kinds of entry
   (`{kind: "pick", anime_id, title, case}` and `{kind: "continuation",
   anime_id, title, because}` — one JSONB column, so no migration; a row
   written before the tag existed has no `kind` and reads as a pick), and the
   model
   that answered (truncated to the column's 64 characters; the provider goes to
   the log rather than a new column). Ten runs per user per 24 h, counted from
   `rec_runs(user_id, created_at)` — no new column; the wait is measured from
   the oldest run in the window. The rate limit is checked before the pool is
   built, so a refused run costs nothing. Check-then-act without a lock, so two
   simultaneous requests can land an eleventh run; accepted, because the limit
   bounds cost rather than stating an invariant.
6. **API**: `GET /api/recs` returns the newest run, the remaining budget,
   `configured`, and — **for admins only, the field is omitted entirely for
   everyone else** — `chain`, so an operator can see how much of the day's free
   tier is left; `POST /api/recs/runs` creates one. `RecRunOut` splits the
   stored list back into `picks` (the model's, with `case`) and
   `continuations` (deterministic, with `because`). Errors map 429 (limit, with
   `retry_after_seconds` and `Retry-After`), 503 (the selected provider's key
   is unset, or the model refused), 502 (upstream), 409 (empty pool), 422
   (prompt over 300 chars).
   Without the selected provider's key the API answers 503 and `config_check`
   logs one WARNING naming the provider and the variable it wanted (not an
   error: a deployment that never wanted recommendations is valid, and
   `/api/health`'s count must still reach zero). The 503 refusal detail is
   provider-neutral — "The model declined this request".

### 5.7 Retention
`retention_sweep` (hourly, priority 200, first run 10 min after worker
start): candidates are `ready|downloaded|matched|failed` episodes with no
live want. Grace anchor = latest of every completion (since M21 every user's
**latest finish**, `max(greatest(watch_progress.completed_at, finished_at))`
(`greatest` ignores NULLs; the moment `GET /api/progress/completed` reports), the `completed` filter dropped, so a rewatch
completion, in a pass or not, is a fresh anchor and a pass finish at T is
deletable G hours after T; `completed_at` alone before, M21 T5),
every `list_entries.updated_at` of a user whose
`progress` covers the episode's number (FR-W5, 2026-09-13 — one grouped join
on `(anime_id, number <= progress)`; the column is an approximation, since it
moves for any change to the row and nothing records "when progress passed
episode 4", and it errs *late*, which for a deletion is the right direction —
and it is **clamped to `file_age_from`**, because an imported stamp can be
months older than a file FR-T3/FR-T4 re-fetched this morning and the sweep
would otherwise delete it before anybody could play it)
and every `wants.dropped_at`; a want that ends
because the show left watching/planned is dropped, not deleted, so it
always leaves an anchor; only a want the user watched past is deleted (its
completion is the anchor). With no anchor at all (manual drops), the
file's own age (`renditions.ready_at`, else `media_files.created_at`).
**The grace follows the anchor's kind (M20 T8, owner 2026-10-13):** a
*watched* anchor (a completion or the progress anchor; `REASON_WATCHED`) uses
`watched_grace_hours` (default 6, `retention/rules.watched_grace_hours`); a
drop (`REASON_DROPPED`) and the file-age case (`REASON_UNWANTED`) keep G days.
Each anchor runs its own deadline (`_Facts.deadline()`): deletable when the
**latest deadline** — max(completion + hours, progress + hours, drop + G) —
is past **and no hold applies**; the reason is built from that latest
deadline, so a completion after a drop cannot cut the drop's G short. `_Facts` gains
four set-based facts for the holds, each a reason the preview names
(`Deletable.hold`, `HOLD_*`): **(a) `pinned`** — the show has any `show_pins`
row (FR-T8); **(b) `partial_recent`** — a `watch_progress` row with
`completed = false` and `position_s > 0` updated within D, **and not finished
since** (`finished_at IS NULL OR finished_at < updated_at`, M21 T5: a row
finished in a rewatch pass keeps `completed = false` with its position at the
end, and is a finish, not a partial; a live report past the mark stamps
`finished_at` and `updated_at` with the same moment, so only a report below
the mark after the finish — a genuine partial replay — reads as one); **(c)
`last_played`** — `max(watch_progress.updated_at)` over every user, held while
`last_played + max(watched_grace_hours, PLAYING_WINDOW = 30 min) > now`
(covers a rewatch played but not yet finished, and a grace of 0 still covers
the minutes after a 90 % completion); **(d) `copy_serving`** — the
offline copy's `last_served_at` within `COPY_SERVING_WINDOW` (10 min; the media
route now touches it at most every 5 min, `SERVED_TOUCH_SECONDS`), lapsing
`COPY_SERVING_CEILING` (6 h, the trip settle's `FETCH_CEILING` value) after
the deadline or the copy's `ready_at`, whichever is later — Arc stores no
first-serve time. Hold (d), without the ceiling, also keeps a "no files on
disk" reset from removing a copy mid-download. The three `watch_progress`
facts (latest finish, last play, last partial) come from **one** grouped
query with filtered aggregates (the table has no index on `episode_id`).
`retention_plan()` returns both lists — `deletable` (what `candidates()`
returns, and what the sweep acts on) and `held` (past grace, kept by a hold)
— so the preview and the sweep stay one rule. `_reason` writes the watched
form in hours ("…; the 6-hour grace period ran out at 11:00 UTC on
2026-06-01") and the others in days as before. A completion replayed from a
device's outbox carries the device's time (`progress.py`), so it may be
deleted at the next sweep; that is intended (spec FR-T1).

**Floor eviction (FR-T6, M20 T8).** After the normal pass and the idle
copies, `retention_sweep` calls `retention/floor.floor_plan` — the one
function the preview calls too. With a floor set and the disk measurable, it
takes `free` (measured, plus `pending_bytes`: what the pass freed but the disk
does not show yet — zero for a real sweep, the pass's and idle copies' bytes
for the preview and a dry run) and, if `storage_hold(free, floor)`, asks
`floor_evictions(need_bytes = floor + 1 GiB − free, exclude = the pass's
episodes)`: every `RETAINED_STATES` episode with bytes, **ignoring grace and
pins**, minus anything with a live want (which covers a pending trip
episode), an `offline_encode` in flight, `copy_serving`, a `pending`
`trip_episodes` row of an active trip, a partial watch updated within 24 h
(`FLOOR_PARTIAL_WINDOW`), or a play within 30 minutes (`PLAYING_WINDOW`),
ordered by `_Facts.watched_order` ascending — `max(last_played,
last_completed)`, else `last_dropped`, else `file_age_from` (least recently
watched, a rewatch counting; ties by id) — and cut at the first prefix
reaching `need`. The handler deletes them one at a time, asking again first
for a live want and for `sweep.in_use_now` (a play within 30 minutes or a copy
served within 10), one commit each, reason `REASON_FLOOR`, measuring the disk
again after each and stopping once free ≥ floor + 1 GiB (the hysteresis
keeps one new download from starting the next eviction). Under
`RETENTION_DRY_RUN` nothing is deleted and the would-be bytes are counted
instead. PROTECTED states are never retained, so never evicted. The preview
sends the plan as `floor[]` with the same reason strings; the Storage tab
renders it as "Floor evictions".

**Leftover pack files (M21 T8, spec FR-T1, owner 2026-11-03, moved from
M17; as built, fix round 1).** `retention/batch_sweep.py`
`leftover_files(session, settings, qbit, *, now, listing)` lists files under
`downloads/batch/<hash>/` that per-episode retention cannot see (a want
withdrawn mid-download leaves the arrived bytes with no `media_files` row).
**Leftovers are swept only from packs that are finished (every wanted file
complete **and** the client fetching nothing in the pack) or gone.** Each pack directory is derived from a `torrents` row of
kind `batch` whose lower-cased hash matches `[0-9a-f]{40}|[0-9a-f]{64}`
(`<downloads>/batch/<hash>`, resolved, like `ingest.in_flight`); an unknown
`batch/<dir>` is out of scope (the library fence keeps it out of the library,
§5.2 step 1). The rule is the pure `leftover_reason(FileFacts)`, which keeps
by default; a file is a candidate only when **all** hold:
- the pack is **not held**: `qbit_state` not in `HELD_PACK_STATES`
  (`awaiting_pick`, and `cancelled`, whose `qbit_cancel` job owns that
  deletion), no pending `pack_picks` row, the client not in
  `qbit.CHECKING_STATES` (moved from `acquisition/jobs.py` with
  `ERROR_STATES`, so neither copy nor handler import is needed), its file
  list readable, and its presence settled (below) — otherwise the whole
  directory is untouchable;
- the pack is **not downloading**: while the client still has it and any
  `wanted = true` row is incomplete, **or** the client is fetching anything in
  it whatever Arc's rows say (`FETCHING_CLIENT_STATES` — `downloading`,
  `forcedDL`, `stalledDL`, `metaDL`, `forcedMetaDL`, `queuedDL` — or any
  listed file at priority > 0 below `COMPLETE_PROGRESS`: the window after
  `release_files` before `qbit_reselect`, or a re-selection that failed while
  the client was down), the whole directory is kept (orchestrator,
  2026-11-04), judged again right before the first unlink. `ingest.in_flight()` stays as a fence: for a
  downloading pack `holds(path)`, otherwise its "no pack row" half;
- no `media_files.path` names it and no `torrent_files` row with
  `wanted = true` claims it (the path matched byte for byte, no Unicode
  normalisation, against the row's `path`, a trailing `.!qB` stripped);
- qBittorrent reports **priority 0** for the row's `file_index` (the client's
  row must carry the same name), **or** the pack is **gone**, which takes
  three agreeing answers: a **non-empty** listing of Arc's category without
  it, `qbit.has(hash)` (any category) false, and the row's `qbit_state`
  already in `GONE_STATES` (`missing`, `stalled`, `unreadable`). A pack the
  client holds in another category, or whose `has` fails, or whose row does
  not agree, is held whole. A file the client lists nowhere (its
  `.<hash>.parts`, say), or at priority > 0, is kept while it holds the pack;
- its mtime is more than `MIN_AGE` (1 h) old; and
- it is a regular file (`lstat`), not a symlink, inside no symlinked
  directory (`os.walk(followlinks=False)`; a symlinked pack directory is
  refused whole), and `safe_path` returns the path unchanged
  (`allowed_roots`, no symlink anywhere on it).

**qBittorrent unreachable, not configured, or answering an empty listing →
no candidates** (fail closed; `client_listing` returns `None` for all three,
the rule T7's pick reconciliation follows); a `files()` call that cannot
connect empties the whole list, one that cannot be parsed holds that pack
while the others are still evaluated. The size reported is the bytes
**allocated** (`min(st_size, st_blocks × 512)`), since a sparse file's
apparent size is its finished size.
`sweep_leftovers(session, settings, qbit, *, dry_run)` is the step: in a dry
run each candidate is logged at INFO ("batch sweep dry run: would delete a
leftover pack file", with `path`, `bytes`, `reason`, `torrent_id`) and nothing
is removed or rechecked. Otherwise, per pack, **right before its first
unlink** the client is asked again (`info(hash)` — absent for a gone pack,
present and not checking otherwise — and `files(hash)` with fresh
`torrent_files` rows: still not downloading, each file still unclaimed at
priority 0); any change or failure keeps that pack's files. Each file is then
re-checked in the database (`wanted` claim, `media_files`, pending pick, held
state) and on disk (`lstat`, age, `safe_path`), removed through
`delete.remove_file` (the deleter's own confinement re-check), and
`delete.prune_empty_dirs` removes the directories it left empty up to the
pack directory — the pack directory itself only when the client no longer has
the pack, and never `batch/`. **Each pack the client still holds that lost a
file this run is rechecked once** (`qbit.recheck([hash])`, logged): otherwise
libtorrent keeps believing it has the deleted pieces, and a later claim on
that file would come out with holes. M20.4's recheck cool-down lives in the
poll's process-local memo, which this module does not read; once per hourly
run per pack is the bound. One file's failure is logged and the rest go on;
nothing is written to the database. It runs in the hourly `retention_sweep`
after the episode pass, the idle copies and the floor eviction
(`_sweep_pack_leftovers`, which builds its own `QbitClient`, never fails the
sweep, and on any error rolls the session back so `sweep_live_leftovers` and
`prune_remembered` still run), dry while `batch_sweep_dry_run` (seeded true)
**or** `RETENTION_DRY_RUN` is set; the sweep's summary line carries
`leftover_files`, `leftover_candidates`, `leftover_bytes` and
`leftover_dry_run`. `GET /api/retention/preview` carries `leftover_files[]`
(`{path, bytes, torrent_id, reason}`), `leftover_bytes`,
`batch_sweep_dry_run` (the **effective** state: the setting or
`RETENTION_DRY_RUN`) and `leftover_checked` (false when qBittorrent could not
be asked inside the status probe's budget, or listed nothing — the list is
then empty; the listing is asked once and passed through); the admin Storage
tab shows them under "Leftover pack files" with the dry-run state and a link
to the Rules tab, where the switch lives.

Deletion: qBittorrent torrent with files
(Arc category only; "not in client" is a no-op), rendition dir, source
dir `downloads/<id>` or the manual-drop file, then the rows, then
`→ not_wanted` (edges added for `downloaded|matched|failed`). **A single's
`torrents` row is kept, not deleted** (M20 T9, FR-T3, `delete._delete_rows`):
one that did its job (`delete.remembers`: a single, finished —
`completed_at` set —, not decided against, and the episode, read before the
reset, not `failed`) becomes the **remembered release** — `qbit_state =
'evicted'`, `evicted_at = now`, `progress = 0`, `completed_at = null` — which
the next want's `search_release` re-adds before asking Nyaa (§5.1a). Every
other row (decided, never finished, behind a broken file) is deleted as
before; one already `evicted` is left alone. Last in each sweep,
`delete.prune_remembered` deletes `evicted` rows whose `evicted_at` is older
than `REMEMBER_DAYS` (180; rows only, honours the dry run; logged as
`remembered_forgotten`). Batches are unchanged (below; FR-A11). Every path
is resolved and re-checked against `renditions`/`downloads`/`manual` roots
right before removal; symlinks and out-of-root paths are refused; a live
want is re-checked immediately before deleting; `RETENTION_DRY_RUN` logs
the plan only. A `ready` episode with no files on disk is reset to
`not_wanted` with reason "no files on disk". The deletion also removes the
episode's leftover dropped want rows, except stale ones (they prevent a
fetch → drop → delete loop). `retained_bytes` measures `renditions.dir`
when set. FR-T2 in `compute_wants`: a live want on a `ready`
episode is dropped ("unwatched for D days") when
`greatest(ready_at, list_entries.updated_at) < now − D` and the user has
not completed it; a stale-dropped want is revived only by an Arc-side action
(`updated_by = arc` and `updated_at > dropped_at`); a MAL import keeps
the row's `updated_at` when MAL omits one and nothing changed, so an
unchanged six-hourly import can never keep a want alive. A qBittorrent
outage skips that episode for this sweep only. Admin:
`GET /api/retention/preview` (since M20 also `held[]` with each row's `hold`,
`floor[]` while under the floor, and `watched_grace_hours` / `grace_days`), `POST /api/retention/sweep`,
`POST /api/episodes/{id}/delete-files`; `retained_bytes` on
`GET /api/acquisition/status`; `GET /api/retention/disk` carries
`pinned[]` — `{anime_id, anime_title, users, episodes, bytes}` per pinned
show, largest first, from `services/pins.pinned_usage` (sources and copies
from their size columns, renditions measured on a worker thread, retained
episodes only). Pins: `PUT`/`DELETE /api/anime/{id}/pin` (§5b), and `pinned`
(the caller's own) on `GET /api/anime/{id}`.

**A batch-backed episode (FR-A11, 2026-09-18) needs almost no code here, and
that is the design rather than luck.** Its file lives in
`downloads/batch/<hash>/`, so `downloads/<episode id>` does not exist and the
file lands in `Targets.loose_files` — unlinked one file at a time and charged
at its own `media_files.size`, which is per-episode accounting already correct.
Its `torrents` row has a **null `episode_id`**, so `Targets.torrent_hashes` is
empty and the delete-with-files above cannot reach the pack: *delete the file,
keep the torrent* falls out of the data model. The two additions are
`Targets.torrent_file_ids` — the claims, named by the preview and the dry run,
loaded set-based in `_facts` like every other fact; the preview sends their
count per row as `torrent_files` and the admin Storage tab adds them up into one
line, "N batch file claims released", beside the bytes — and one step in
`delete_episode_files`, **before anything is unlinked**: the rows are un-wanted
(`claims.release_files`) and a `qbit_reselect` is queued per torrent, because a
pack started again for another episode would otherwise re-fetch exactly what
retention just removed. `episode_id` is **kept** on the row, so FR-T3's
"re-acquired" is `batch.claim_existing` with no Nyaa request at all. What
becomes of the pack is `batch.disposition` inside that job and nowhere else:
KEEP while another episode still wants a file, STOP while some show it holds is
watching/planned/on-hold, DELETE with its files otherwise — which is how
sweeping the *last* file of a finished show removes a torrent that retention
never names. `retained_usage` is unchanged: it sums `media_files.size` joined
to the episode, which for a pack is the one file. **What retention cannot see
is a cancelled member's partial bytes**: a want withdrawn mid-download leaves
whatever had arrived inside `downloads/batch/<hash>/` with no `media_files` row
naming it and no episode to charge it to, so it sits there until the pack itself
reaches DELETE — which for a show somebody keeps on their list may be never
(the leftover sweep above, M21 T8, is the fix).

**The small offline copies (M19 T1, FR-P6, FR-T7).** Four additions, all in
`retention/sweep.py` and `retention/delete.py`:
- **The copy goes with its episode.** `Targets` gains `offline_file` (the
  resolved, checked `offline/<id>.mp4`, charged at its size) and `offline_copy`
  (whether an `offline_copies` row exists — a row whose file is gone is a
  leftover like any other); `_facts` loads the rows set-based; `delete_episode_
  files` unlinks the file with the loose files and deletes the row with the
  other rows. `Removed` reports `offline_file`/`offline_copies`.
- **`allowed_roots` gains `settings.offline_dir`** (four roots), so the copy
  passes the same symlink/confinement re-check as every other deletion.
- **Never a source mid-encode.** `media/copies.encoding_episode_ids` — episodes
  with a *pending or running* `offline_encode` job — is excluded from
  `candidates` and asked again by `delete_episode_files` immediately before
  anything irreversible (the manual delete included), which answers
  `acted=False`. It also locks the episode row `FOR UPDATE` first (the lock
  `request_copy` takes), and removes the copy file and row found **at delete
  time** by the id, not the plan's snapshot, so a copy requested since the plan
  goes too. A `preparing` row with no live job behind it is a dead encode
  and does **not** pin the source.
- **Idle copies.** After the episode loop the hourly `retention_sweep` asks
  `idle_copies(now, offline_idle_period())`: `ready` copies of `ready` episodes
  whose `coalesce(last_served_at, ready_at)` is older than `offline_idle_days`
  (default 7, floor 1), minus any with an encode in flight and any an active
  trip is still waiting on (a `pending` `trip_episodes` row — FR-A12, whose
  own 14-day clock is longer) or that an active trip's device holds unwatched
  (`trips.rules.held_episode_ids`, 2026-10-30), and
  `delete_idle_copy` removes file and row (committed one at a time, dry-run
  honoured). The episode is untouched — it still streams, and the next Keep
  offline makes the copy again. A non-ready episode's copy (a trip's) is not
  this rule's: the trip settle and sweep own it (§5.4e part 2). **Held copies
  survive retention** (2026-10-30): the grace sweep, the floor eviction and
  the admin's `delete_episode_files` job pass `keep_copy=True` for an
  episode whose copy an active trip's device holds unwatched
  (`retention.jobs._held`), so its source and rendition go and the episode
  rests `not_wanted` holding only the copy, like a trip-only one.
- `retained_usage` gains `offline_bytes` (`SUM(offline_copies.size)` over
  `ready` rows, every episode — a trip's copy sits on the disk for an episode
  that is not retained) and `total` includes it; `GET /api/retention/disk`
  sends it as `retained.offline_bytes`.

### 5.0 Catalogue sources and fallback (M3b)
- `CatalogSource` protocol: `search(q, page)`, `by_anilist_id(id)`,
  `by_mal_id(id)`, `season(year, season)`; implementations `AniListSource`
  and `MalSource`. Both return the same `CatalogMedia` dataclass with
  `source` set.
- `CatalogService` tries AniList first and falls back to MAL on connection
  error, timeout, 5xx, or AniList's "temporarily disabled" 403. A circuit
  breaker opens after a failure and skips AniList for 5 minutes (probing on
  the next call after that), so an outage never costs a timeout per request.
  If both fail: 502 `catalogue is unavailable`.
- **Search is local, then offline, then live** (`catalog/local.py` +
  `catalog/offline/search.py`, M15 / M15.5). The cached `anime` rows are
  matched before the upstream call and put in front of the live page: the
  query is split on whitespace and every word must appear, as a
  case-insensitive `ILIKE` substring, in `title_romaji`, `title_english` or the
  `synonyms` JSONB cast to text — not necessarily the same field for each word.
  `%` and `_` in the query are escaped. Ordering: exact title match, then
  prefix, then the shows the caller follows, then `popularity DESC NULLS LAST`,
  then id; capped at 20. The merge is by internal id, local hit winning, and
  happens on `page=1` only — the local hits are not paginated, so repeating
  them under `page=2` would show the same cards twice. An upstream failure with
  local hits is a 200, not a 502; only an empty local result on a failed
  upstream is a 502. Why: with AniList disabled, MAL's search matches whole
  words from the start of a title, so "jobless reincarnation" found nothing
  while the show sat cached, on the owner's list, with an episode downloading.
  **Then the offline catalogue** (M15.5): the same word-by-word rule over
  `offline_anime.search_text` (title + every synonym, lowercased, trigram GIN),
  ranked exact name → prefix → `score DESC NULLS LAST` → type (TV/MOVIE/ONA
  ahead of OVA/SPECIAL) → episodes → id. Exact/prefix are judged against the
  whole name list, not the title alone, because manami publishes one romaji
  title and the English name is a synonym. Those hits are **materialised as
  `anime` rows** (`offline/materialise.py`) so each has an internal id its card
  can link to, and entries carrying neither an AniList nor a MAL id are
  dropped. The two local blocks together are capped at 20 (`PRE_LIVE_LIMIT`),
  so the offline block only fills what the cache left. A 502 now needs *both*
  local tables empty on a failed upstream.
- Breakers are per API process (on `app.state`) and per job run (a fresh
  breaker per scheduled job, so each sweep re-probes a source that was down).
- A cached row is served when a source reports the id as not found, so a
  show already on someone's list never 404s because one source dropped it.
- MAL premiere rule: episode 1 airs on `start_date` at the broadcast time
  (the weekday is ignored for the premiere; later episodes are weekly from
  there). A missing broadcast slot defaults to 23:00 JST so the calendar
  day survives west of Japan. Partial `start_date` values (year or
  year-month) yield no synthesised dates. `num_episodes: 0` (uncounted
  airing show) yields no episode rows from MAL.
- When AniList's schedule starts above episode 1 (premiere blocks), the
  estimated or undated rows below its first published episode are back-filled weekly
  backwards from that episode and stay flagged estimated; published dates
  always win and no two episodes share an instant.
- Upserts insert inside a savepoint and retry via lookup on a unique-key
  collision, so two concurrent first-time upserts of one show (e.g. a search
  racing the reconcile job) converge on one row.
- Identity: `anime.id` is internal. Upserts look up by `anilist_id`, then by
  `mal_id`; AniList payloads carry `idMal`, so an AniList upsert attaches to
  a MAL-first row instead of creating a second one. Since M15.5 a payload
  carrying only one of the two ids has the other **filled from the offline id
  map before the lookup** (`offline/ids.py`, Fribb first then manami's parsed
  cross-ids), so a MAL-found show lands on the row AniList made — and the
  other way round — with no network at all. Only a null id is ever filled, and
  an id two map rows disagree about is declined rather than guessed.
  `detail_source` records which source last filled the detail columns; MAL data
  never overwrites AniList-sourced detail, AniList always overwrites
  MAL-sourced detail.
- Source strength for rule 3 is `SOURCE_STRENGTH` = AniList, MAL, **offline**
  (`catalog/source.py`); `SOURCE_NAMES` stays the two *live* sources
  `CatalogService` tries and reports on. So an offline-materialised row fills
  nulls only, never sets `refreshed_at` or `detail_source` (opening it still
  triggers a real fetch), and the first live payload for the show overwrites
  every column it wrote. `synonyms` and `studio` are written by the
  materialiser where the row has none — the synonym list is what makes the
  next local search and the filename matcher find the show.
- MAL-sourced episodes: `air_at` synthesised from `start_date` + broadcast
  weekday/time (JST) for 1..num_episodes, `air_at_estimated = true`; AniList
  schedule data replaces them and clears the flag.
- Jobs: `catalog_reconcile` (hourly; since M15.5 it first fills missing
  `anilist_id` from the offline id map for up to 500 MAL-only rows with no
  network and no health gate — the pass that works *during* the outage that
  created those rows — and only then, when AniList is healthy, asks
  `Media(idMal:)` about the leftovers), `catalog_season_sweep` (daily at 03:30
  UTC, and at worker start when the current season has no cached rows:
  upsert the current and next season's summaries from whichever source is
  up, including `nextAiringEpisode`; MAL-sourced airing shows get a
  synthesised `next_airing` from their broadcast slot, marked
  `estimated`, episode number unknown). When **both live sources fail** for a
  season the sweep seeds it from `offline_season()` instead (M15.5): the
  titles, as `source="offline"` summaries with no `next_airing` and no
  episodes, so the season page lists them and the schedule shows them
  unscheduled until a source answers again (FR-C7). The fallback lives in the
  sweep rather than inside `CatalogService`, which is a composite of two HTTP
  sources and holds no session — and is the only caller of `season()`.
  After the summary upsert the sweep enqueues a detail refresh (which
  brings the airing schedule) for every current-season TV/TV_SHORT/ONA row
  with no `next_airing` and no episode rows, spaced 5 s, max 60 per sweep,
  so most of the season gets a weekday within the hour.
- An estimated (MAL) `next_airing` never replaces an existing blob on a row
  whose summary or detail came from AniList, and never replaces a published
  one; AniList blobs always replace MAL ones. The schedule exposes
  `next_at_estimated` so the UI can mark synthesised times.
- **Season grid membership (2026-09-13; the current view's carry-in source
  is `airing_between` since 2026-10-04, see "Dated current view" below —
  `on_air_this_week` remains the hero pool's rule).** `catalog/schedule.py` builds two
  statements and the router runs them. `season_members(year, season)` is the
  catalogue's own answer — the rows tagged with that season — and is the whole
  rule for a prev/next view, which is a catalogue browse. The **current**
  season's grid is a calendar, so it adds `airing_this_week(now)`: `anime`
  rows with `status = RELEASING`, a weekly format (TV/TV_SHORT/ONA), and a
  known air time within `AIRING_WINDOW` (7 days either side of now) — the
  cached `next_airing` blob's `airingAt`, compared as epoch seconds in SQL,
  or, only where the row has no blob at all, an `EXISTS` over `episodes.air_at`
  in the same window. The rule itself lives in `on_air_this_week(now)`, a
  `WHERE` clause `airing_this_week` wraps in a statement and the TMDB art
  passes compose into one of their own (§5.8, 2026-09-17) — one definition, two
  callers. One extra query, merged by `anime.id` with the season's own rows
  winning; still cache-only, no live call. The trailing edge is the
  same 7 days as the staleness rule below, so a row is never pulled in for a
  slot placement then discards. A `RELEASING` row with no air time anywhere is
  not carried in — nothing would place it on a weekday — and its own season's
  page still lists it as unscheduled. Non-weekly formats are excluded so the
  current season's `unscheduled` list stays its own films and OVAs. The season
  tag is never rewritten; `ScheduleEntry.carried_over` says the row is here for
  being on air, and the client renders "Since Spring 2026" from the summary's
  own `season`/`season_year` (nothing for a row with no season year, e.g. a
  long-runner). Found on That Time I Got Reincarnated as a Slime Season 4:
  `RELEASING`, episode 23 on Friday 2026-09-18, tagged `SPRING 2026`, absent
  from the Summer 2026 grid. Home's `behind`/`new_this_week` were checked and
  are season-agnostic by construction (they start from the caller's list and
  the episodes' dates); a test pins it. `catalog_refresh_all` and
  `catalog_pre_air` were already season-blind — `status = RELEASING` and a
  `next_airing` in the hour — so the carried-in rows stay as fresh as any
  other; tests pin that too.
- **Dated current view (2026-10-04, owner).** The current season's layout is
  `place_dated(rows, tz, now, dates)` over `displayed_dates(now, tz)` — Monday
  of the user's local week through `today + DAYS_AHEAD` with `DAYS_AHEAD = 6`,
  so 7–13 dates. Carry-in candidates are `airing_between(start, end)` over
  `range_bounds(dates)`: every weekly-format show of any season and any
  status with a `next_airing` slot or a dated episode inside the range — which
  also brings next season's premiere in the turnover week and a finished
  show's finale. The hero pool's `on_air_this_week` is not used here and did
  not change. The router adds one query for
  the episodes dated inside `range_bounds(dates)` (local midnight to local
  midnight) and one for the first dated episode of the season's
  `NOT_YET_RELEASED` rows. A weekly-format show is placed on each displayed
  date with evidence, the first to name a date placing the show and a later
  episode on the same date widening it to `last_episode` ("Ep 3–4"): the
  fresh `next_airing` slot; an `Episode` row dated that day with a number
  below the slot's episode (rows at or past it are the slot's to place); and,
  for a `RELEASING` show with **no dated episode rows at all**, the slot minus
  7 days, only when that instant is `<= now` — as episode − 1 for a slot
  naming episode > 1, or with no number for a MAL slot naming none, the
  latter only when the show's season tag ended before that date (Arc keeps no
  start date; an untagged long-runner gets no inference). A `FINISHED` show is
  placed by its dated rows alone (never its slot, never an inference); the
  season's own finished shows with nothing in range go to `ended`, which the
  page draws on no date and Search/Home list. The entry's
  `next_episode`/`next_at` name the episode of *that* day, so `watched_marks`
  — now keyed `(anime_id, number)` — ticks aired days. A season row with
  no evidence goes to `unscheduled`, carrying `starts_on` (local date of the
  slot, else the first dated episode) when `NOT_YET_RELEASED`; a carried-in
  row with none is dropped. Films/OVAs/specials are unscheduled exactly as
  before. Wire: `ScheduleDay.date`, `ScheduleEntry.starts_on` and
  `ScheduleEntry.last_episode` (nullable, null on a browse) and
  `SchedulePage.ended` (empty on a browse). An unscheduled `RELEASING` row
  with a `next_at` past the range reads "Next 13 Oct" client-side. The browse
  layout (`place_entries`) is unchanged.
- Schedule placement (browse): a `next_airing` older than 7 days is ignored (hiatus)
  and the row falls back to its last real episode air time (the *highest-
  numbered* episode with one, not `max(air_at)`). The aired rule
  (`air_at <= now`, estimated dates count, RELEASING boundary, FINISHED
  fallback) lives in one place, `catalog/airing.py`, used by the show page
  and by behind-by.
- **Airing sanity (2026-09-12).** Two rules in `catalog/airing.py` sit over the
  stored dates, because both sources publish ones that cannot be true: a
  `FINISHED` show has no future episodes (every episode counts as aired
  whatever its `air_at`), and an episode dated *after* a higher-numbered one is
  non-monotonic — it is reported `air_at_estimated` (the client's "est."
  marker) and counts as aired by the earlier of its own date and the next
  episode's. Derived, never written: the row keeps the date the source
  published, so the next refresh can still correct it. Every reader of
  aired-ness gets both for free — show page rows, behind-by, the acquisition
  window, `aired_episodes` — since all of them already go through
  `aired_through`/`is_aired`. Found on One Room 3rd Season (AniList 205068,
  MAL 64683): `FINISHED`, episode 3 dated 2026-09-27 between episodes that
  aired in August and early September.

### 5.0a Offline catalogue (M15.5)

Two public datasets, imported weekly into `offline_anime` and `offline_ids`,
so that search, filename matching and id mapping have a source that **cannot be
unreachable** (FR-C6). It exists because AniList suspended its third-party API
for three days in September 2026 and took all three with it.

- **Sources.** manami's `anime-offline-database` — one zstd-compressed JSONL
  release asset, ≈ 6 MB compressed / 62 MB raw, ≈ 41.5k anime, every
  alternative title each one has ever been released under — and Fribb's
  `anime-lists` (`anime-list-full.json`, ≈ 7.5 MB), the cross-id map that adds
  TMDB series + season, TVDB and IMDb. Neither needs a key. `OFFLINE_MANAMI_URL`
  points at `releases/latest`, deliberately: the point of a weekly job is that
  it picks up the week's release.
- **Download** (`catalog/offline/download.py`) streams to a temporary file
  under `DATA_DIR/offline`, hashing as it goes (sha256, 60 s timeouts, 1 MiB
  chunks), and deletes it afterwards whatever happens. Nothing holds either
  file in memory. The reader sniffs zstd's frame magic rather than trusting a
  file name, which is what lets the test fixture be a plain `.jsonl` slice.
- **Parse** (`parse.py`) is pure functions, and the hard part is leniency:
  every field in both files is optional in practice. `animeSeason.year` is null
  for 1,557 titles; `themoviedb_id` is `{"tv": N}`, `{"movie": [N, …]}`, null,
  or a bare integer in older entries; `imdb_id` is a list now and was a string
  before; manami carries records with no MyAnimeList source at all. Ids are
  parsed out of the entry's `sources` URLs (anilist.co, myanimelist.net,
  kitsu.app **and** the old kitsu.io, anidb.net; the other six hosts are
  ignored). An unreadable line is skipped, not fatal. The only thing that
  disqualifies a record is having no title.
- **Replace-on-import** (`importer.py`), in **one transaction** per source:
  `DELETE` every row, insert the new ones in chunks of 2000, upsert the
  `offline_imports` row, commit. `DELETE` rather than `TRUNCATE` on purpose —
  `TRUNCATE` takes an `ACCESS EXCLUSIVE` lock and would block every concurrent
  reader; this way a reader sees last week's rows until the commit and this
  week's after it, never a half-replaced table. An import whose checksum
  matches the loaded one is skipped entirely (unless the table is empty, which
  is a state to repair rather than preserve). Measured on the real files: 37 s
  for a full import of 41,537 + 32,281 rows, 2.4 s when nothing changed.
- **Independent sources.** `import_offline_catalogue` imports manami and Fribb
  in separate transactions with separate error handling: one failing keeps its
  existing rows and does not stop the other, and the job raises only when
  *both* failed — a job that always succeeded would never be retried, and one
  that failed when half worked would redo the half that did.
- **Schedule.** Weekly cron, Monday 03:30 UTC (`arc/worker.py`), plus once at
  start-up when `offline_imports` is empty: a deployment that has never
  imported would otherwise have no offline catalogue for up to seven days,
  which is exactly the window it exists to cover. `python -m arc.cli
  import-catalogue` runs it inline for an operator who does not want to wait
  (and exits 1 if *either* source failed — stricter than the job, because a
  person is watching).
- **Staleness.** `GET /api/catalogue/offline` reports the loaded versions, the
  row counts and `stale` — true when manami has never been imported or its
  import is older than `OFFLINE_CATALOGUE_STALE_DAYS` (14, two missed weekly
  runs). The admin **Storage tab** shows it: one row per source with its
  version (Fribb's ETag truncated to 12 characters), row count and relative
  age, the weekly schedule, and — when `stale` — the line that names
  `python -m arc.cli import-catalogue`.
- **What reads them** (M15.5 bullets 2 and 3, implemented): `offline/search.py`
  (`offline_search` for the search endpoint and the matcher, `offline_season`
  for the sweep), `offline/materialise.py` (offline row → `anime` row, as the
  weakest source), `offline/ids.py` (the AniList ↔ MAL map used by the cache
  upsert and by `catalog_reconcile`). manami's vocabulary is mapped on the way
  in: `ONGOING`→`RELEASING`, `UPCOMING`→`NOT_YET_RELEASED`, `UNKNOWN`→null,
  season `UNDEFINED`→null, `episodes: 0`→null, `score`×10 → `average_score`,
  `picture`→`cover_url`, `studios[0]`→`studio` (title-cased only when the
  dataset lowercased the whole name). The title goes to `title_romaji` and
  `title_english` is left null — nothing guesses which synonym is the English
  one. The TMDB enrichment the id map also exists for (bullet 4) is separate.

### 5.8 TMDB enrichment (M15.5)

AniList is the best catalogue Arc has and it is still missing things: a show
that arrived through MAL during an outage has a 230 px cover and no banner, and
even an AniList row often has no episode stills and no staff beyond the studio.
TMDB has all three. It is reached **by id only** — Arc never searches it — over
the cross-id map of §5.0a: `anime` → `offline_ids` (by AniList id, else MAL id)
→ `tmdb_tv_id` (+ `tmdb_season`) or `tmdb_movie_id`. AniList publishes no TMDB
id at all, which is why the offline import is a prerequisite for this.

- **What is filled.** `anime.backdrop_url` and `anime.banner_url` from the
  backdrop (`w1280`),
  `anime.cover_large_url` from the poster (`w780`), `episodes.still_url` from
  each episode's still (`w300`) and `episodes.title` from its name, and
  `anime.credits` from the series crew mapped onto the same six roles the
  AniList path produces (`services/catalog/credits.py`). Image sizes and the
  `https://image.tmdb.org/t/p/` base are constants, not a `/configuration`
  call: that answer has not changed in a decade and asking would be a request
  per sweep to learn a constant.
- **`backdrop_url` is TMDB's own column** (owner, 2026-09-13) and the one
  exception to the rule below: it is written whenever TMDB has a backdrop and
  the row does not already hold that same URL, so an older TMDB answer is
  replaced and a re-run of a filled row still plans nothing. Nobody else writes
  it — the AniList/MAL/offline upserts do not name it (§5.0), which is the
  whole reason it exists as a column rather than as a TMDB value in
  `banner_url`: rule 3 would keep the enrichment out of every row AniList had
  filled, and an AniList refresh would overwrite what did land with the
  4.75:1 strip no frame can show.
- **Never overwrite** (cache rule 3, one source further down). TMDB is the
  weakest source Arc has, so it fills nulls and touches nothing else.
  `cover_url` is not its column — MAL's 230 px cover stays. `credits` is
  filled where there is nothing and *completed* where a weaker source left only
  the studio row; a column `detail_source = anilist` has filled is AniList's
  outright, however short its answer. An episode title or still is written only
  where there is none, and no episode row is ever created (rule 4).
- **Which season.** `offline_ids.tmdb_season` when the series has it. Failing
  that: the season whose `air_date` year is `anime.season_year`, and among
  those the one whose `episode_count` is closest to `anime.episodes`; failing
  *that*, a series with exactly one (non-special) season whose count agrees.
  Anything else resolves to no season, and the show gets its backdrop and
  poster with no stills — a still from the wrong cour is worse than none.
- **Crew.** TMDB's job strings are an exact-match table
  (`tmdb/enrich.py::CREW_JOBS`), separate from AniList's
  (`anilist/extras.py::ROLE_CREDITS`) only because the two spell the same jobs
  differently ("Original Music Composer" vs "Music"); both match the job
  *whole*, since "Music Director" is neither the director nor the composer.
  `aggregate_credits` rather than `credits`, because its per-job
  `episode_count` is what tells the series director (38 episodes) from the
  twenty-two people credited as "Director" on two each. Two names per role.
- **Jobs and pacing.** `tmdb_enrich` (one show) and `tmdb_enrich_all` (nightly
  at 04:10 UTC, after the catalogue sweep). The sweep runs **two passes** in
  order, capped at 300 shows between them and spacing its children 2 s apart:
  1. **Watched** shows that the id map can reach and that still have a hole.
     Full enrichment: three requests, art + stills + credits. "Watched" is
     three ways in, any one of which is enough (`_worth_enriching`): a list
     entry in `FOLLOWED_STATUSES`, **any user's `watch_progress` on an episode
     of the show**, or **an episode Arc holds ready** (`episodes.state =
     ready`, or a `renditions` row with `ready_at` set). The last two were
     added on 2026-09-12: Arc plays what it holds whether or not the show was
     ever added to a list, and a show watched off-list could otherwise never
     gain a single episode still.
  2. Shows **the Home hero can offer** — `hero_pool_members` — that the id map
     can reach and that are missing any of the three art columns, most popular
     first (`popularity DESC NULLS LAST`). **Art only**: one `/tv/{id}`,
     backdrop + poster, no season and no credits call — `{"anime_id": N,
     "art_only": true}` in the payload, honoured by `_fetch` and by
     `plan_enrichment(..., art_only=True)`. The statement also returns a
     `carried_in` flag per row (`_in_current_seasons(now) IS NOT TRUE` — `NOT
     NULL` is `NULL`, and a long-runner may carry no season tag at all), which
     is the count on the sweep's INFO line.

  Pass 2 exists because the Home hero offers shows the viewer does *not*
  follow, so under the followed-only rule nothing it showed could ever be
  enriched (owner, 2026-09-12). The client paces at 4 req/s and shares one
  process-wide breaker, so a 429 or a 5xx stops the rest of the night instead
  of timing out three hundred times.
- **The hero pool (2026-09-17).** `services/tmdb/jobs.py::hero_pool_members` is
  the one predicate both art paths — pass 2 and `enqueue_hero_art` — select on:
  `(current season OR next season)` **OR** on air this week, the second clause
  *composed from* `catalog/schedule.py::on_air_this_week` rather than restated,
  so the set that gets asked for art cannot drift from the set the hero picks
  from. It was "this season or next" alone until One Piece turned up on a
  production slide with the blurred-poster wash: AniList 21, `RELEASING`, tagged
  `FALL 1999`, mapped to TMDB 37854, `backdrop_url` null, and **no `tmdb_enrich`
  job ever queued for it** in the queue's whole history. The hero's pool on the
  client is the cached current-season grid (`Home.tsx::seasonShows` over
  `GET /api/schedule`, `carried_over` rows included) plus the last
  recommendation run's picks, and those picks are filtered to the current or
  next season before they can reach a slide — so the grid's carried-in rows
  (§5.0, "Season grid membership") were exactly the shows the hero could offer
  and neither art path could ever reach. The predicate is a superset of the
  client's pool by one thing, all of next season rather than only the picks from
  it, which pass 2 already wanted; it is narrower nowhere, which is the property
  that matters. Backfill needs nothing of its own: `SWEEP_LIMIT` and
  `HERO_ART_LIMIT` are unchanged and both queries are popularity-ordered, so a
  long-runner is at the front of the first sweep and the first page load.
- **What counts as a hole.** A mapped row missing *any* of `backdrop_url`,
  `banner_url` or `cover_large_url` (`_missing_key_art`), or with an aired
  episode that has no still, or — in the nightly sweep only — with no credits
  beyond the studio row. Adding `backdrop_url` to that list is what fills the
  rows that predate the column: the first night after the migration queues up
  to 300 of them and the rest follow on the nights after (owner, 2026-09-13).
- **On demand.** `catalog_refresh` queues one enrichment when it leaves a
  followed show short of any of the three art columns, or with an aired episode
  that has no still. `GET /api/home` queues two kinds, in this order and
  waiting for neither:
  1. **Full** enrichments (`enqueue_episode_stills`, up to `STILL_LIMIT` = 8)
     for the shows on the page's 16:9 shelves — Continue watching, then Ready
     to watch, then the week's episodes — whose card episode has no
     `still_url` and which the id map can reach. (The third is no longer a
     16:9 card since the This-week shelf became a broadcast time and a 2:3
     thumb, but it is still the week's episodes, which are the ones a still is
     most likely to be missing for; the order is the page's, so the eight the
     limit allows go to the cards nearest the top.) The nightly sweep reaches these shows too, but "tonight" is the
     wrong answer for the card somebody is looking at now (owner, 2026-09-12).
  2. **Art-only** enrichments for up to 12 shows of the hero pool
     (`hero_pool_members`, above) with no `backdrop_url`
     (`_missing_hero_art`) — the pool the client's hero picks its six slides
     from, ranked the same way. Until 2026-09-13 the test was "no artwork at
     all", which this subsumes: a row with nothing has no backdrop either, and
     the rows it adds are the ones the hero could only ever wash (an AniList
     strip and a poster). Until 2026-09-17 the *pool* was this season and next,
     which is narrower than the hero itself.

  And `POST /api/anime/{id}/sample` queues a **full** enrichment for that one
  show (`enqueue_show_enrichment`, FR-A8, owner 2026-09-13): the episode it is
  about to fetch is a 16:9 card, and before this its still arrived with the
  nightly sweep — or whenever the viewer next happened to open Home, since
  the Home shelves were the only thing that asked. The show page never did. The
  single-row form of the same query: the id map must reach the show and a hole
  must remain (missing art in any of the three columns, or an aired episode
  with no still — credits are the sweep's business, since nobody presses a
  button for a staff list), and it never fails the sample, which does not wait
  on it.

  **And `GET /api/anime/{id}` now does the same** (owner, 2026-09-13 — the
  fourth trigger, and the one that closes the hole: a series nobody follows,
  that no shelf carries and nobody has sampled, was reached by *none* of the
  three above, so its episode rows kept the striped placeholder until the sweep
  happened to get to it). The route first asks whether the offline id map
  reaches the show at all (`tmdb_ids_for`, the row-level twin of `_mapped`) —
  one SELECT, and the answer goes on the response as `tmdb_mapped` — and calls
  `enqueue_show_enrichment` only when it does, so an unmapped page costs one
  query and a page whose art is complete costs two and queues nothing. The job
  row is committed with the refreshed catalogue row, in the commit the route
  already makes; nothing waits on the fetch, and the page renders the art it
  already holds.

  The client closes the loop on `tmdb_mapped` (`useAnime`, `Show.tsx`): while a
  **mapped** show has an aired episode with no `still_url`, the show page
  re-asks every 5 s for 30 s (`STILL_POLL_MS`, `STILL_POLL_WINDOW_MS` — six
  tries), which is how the stills the open just queued appear without a reload;
  whichever of that and the acquisition poll (FR-A7) wants the sooner answer
  wins. It never polls an unmapped show — TMDB cannot answer for one.

  There is **no caption** about missing pictures any more (owner, 2026-09-17).
  A row or card with no `still_url` falls back to the show's `backdrop_url`
  (16:9 by construction, so it fills the slot untouched) and then to the key
  visual framed inside it, so a show the id map cannot reach — One-Room TA,
  AniList 205068 — carries its own artwork down the list instead of fourteen
  stripes under a sentence explaining them. `tmdb_mapped` stays on the response
  for the polling rule above, which is the only thing that still reads it.
  The two surfaces differ in the *frame*, not in the chain: Home's 16:9 tiles
  keep `PosterWash`'s blurred ground (a shelf is eight tiles), and the show
  page's rows pass `ground={null}` for a plain letterboxed poster (a page is
  fifty rows, and fifty 40 px blurs buy a ground nobody looks at).

  Each is one SELECT that also filters out anything already queued, and
  returns nothing once the artwork is in. Everything deduplicates on
  `tmdb_enrich:<anime_id>`, so a show refreshed hourly (or a home page opened
  every ten minutes) does not queue an enrichment an hour; where two callers
  want the same show the richer job is the one that stands, which is why the
  watched pass runs before the season pass and the stills before the hero's
  art.
- **No key, no feature.** The on-demand enqueues above ask first
  (`tmdb_configured`, owner 2026-09-13) and queue nothing without a key, since
  the handler would only log a skip and on a keyless deployment every row stays
  a hole — a page load would otherwise write twenty job rows, and the next one
  twenty more. Both handlers log one INFO line and return when
  `TMDB_API_KEY` is unset; `config_check` says so once at startup in prod
  (warning, not error). `GET /api/health` publishes `tmdb_enabled`, and the
  client shows TMDB's required attribution line under the Home shelves only
  when it is true.

### 5.9 Live updates (M16)

The site updates itself when episodes change state: a new "Ready to watch" tile
on Home, a row flipping to Ready or Downloading on a show page, a still
arriving. No notifications and no sound — the page just stays true. Polling
(§5.8, FR-A7) stays exactly as it is, as the fallback.

- **Source: Postgres `LISTEN`/`NOTIFY`.** The write happens in the worker and
  the tab is talking to the api (§2), so an in-process bus cannot carry it and
  the one thing both processes already hold a connection to is the database.
  `arc/services/events.py` publishes on one channel, `arc_events`.
- **Published from the write, sent by the commit.** Three publishers, each the
  single writer of the thing it announces: `transition()` (every episode state
  change, §5.1a), `apply_enrichment()` (artwork landing, §5.8, and only when
  it actually wrote something) and `media/copies.publish_copy()` (a small
  offline copy queued, preparing, ready or failed — kind `offline_copy`, whose
  `state` is the copy's; M19, §5.3b). An idle copy's deletion publishes
  nothing: the next read answers `none`. Neither sends anything itself — `publish()`
  *stages* the payload on the session's `info`, and a `before_commit` listener
  on SQLAlchemy's `Session` turns the staged list into `pg_notify` calls
  **inside the committing transaction**. Postgres delivers a notification only
  if that transaction commits, so a failed job or a rolled-back handler cannot
  tell a browser about a row that does not exist. Staging is also what lets
  `transition()` stay synchronous: it holds an ORM object, and
  `object_session()` is enough to reach the transaction it belongs to. The
  `pg_notify` goes through `session.connection().execute` rather than
  `session.execute`, so it cannot autoflush and turn a caller's ordinary
  `IntegrityError` into a `PendingRollbackError` raised from a notification. A
  no-op transition publishes nothing; a failure to `pg_notify` is logged and
  swallowed, because taking down the commit that persisted a transcode for the
  sake of a notification is the wrong trade.
- **A rollback drops the stage — a *savepoint* rollback does not.** One
  listener, on `after_soft_rollback`, guarded by `session.in_transaction()`.
  Both rollback events also fire for `begin_nested()`, which
  `catalog/cache.py` uses to swallow a racing insert and carry on: there the
  outer transaction is alive and about to commit, so clearing the stage would
  throw away events the surrounding work is going to make true. The soft hook
  is the one used because it fires for a rollback that emitted no SQL at all
  *and* fires last — after the unwinding, which is the only point at which
  `in_transaction()` separates the two cases.
- **Payload: ids, and nothing else.**
  `{"kind": "episode_state" | "art" | "offline_copy", "anime_id": N, "episode_id": N | null,
  "state": "…", "ts": iso}` — about 120 bytes, capped at 7,900
  (`MAX_PAYLOAD_BYTES`; Postgres refuses 8,000). A notification is broadcast to
  every listener and read by every signed-in tab, so it carries no titles, no
  paths and no user ids. The client re-asks the endpoints it already had, with
  its own session, and the server answers as it always did.
- **Fan-out: `GET /api/events`**, server-sent events, `CurrentUser` like every
  other route. One `EventBroker` per api process owns one dedicated asyncpg
  connection (the same DSN as the engine, driver name dropped), `LISTEN`s once
  and pushes each payload into a queue per open stream. Built lazily by the
  first stream and closed by the lifespan, so a process nobody streams from
  holds no connection and `uvicorn --reload` cannot leave a listener behind.
  The connection is supervised and re-opened with backoff (1 s → 30 s) when it
  drops; while it is down the streams stay open and silent and polling covers
  the gap. There is **no per-user filtering**: which rows matter to which
  viewer is a question the client answers out of its own cache, and asking it
  here would be a query per event per stream.
- **A stream holds no database connection.** The route asks for its session
  explicitly and `await session.close()`s it before returning the response.
  FastAPI tears a dependency stack down only once the response body is
  finished, and a stream's body finishes when the tab does — so the session
  `CurrentUser` was resolved on, left `idle in transaction` by
  `resolve_session`'s read, would otherwise stay checked out of the pool for as
  long as the tab is open, and a dozen tabs would stall the API. Nothing
  downstream needs it: the user is reduced to an id for one log line and the
  stream talks only to the broker. A pg test asserts against `pg_stat_activity`
  that an open stream holds no unfinished transaction.
- **Limits.** 100 concurrent streams per process (`MAX_STREAMS`), 503 `too many
  live connections` above it — checked in the handler, which is the only place
  a status code is still available, while the queue itself is taken inside the
  response generator so that a client disconnecting before the first read
  cannot leak one against the cap. 200 queued events per stream, and above that
  the **oldest** is dropped with a log line: every payload means "ask again", so
  the newest subsumes the ones in front of it and a stream whose last word is
  the most out of date is the one case where a live update is worse than none.
  A comment line (`: ping`) every 25 s so a proxy does not close an idle
  connection; `Cache-Control: no-cache, no-store, must-revalidate` and
  `X-Accel-Buffering: no`. A frame containing a newline is dropped — it could
  only come from something else `NOTIFY`ing the channel, and a newline is a
  frame boundary. The listener's supervisor catches `Exception`, not a named
  list of driver errors: a half-closed socket raises `asyncpg.InterfaceError`
  or `InternalClientError`, neither of which is an `OSError` or a
  `PostgresError`, and an unlisted exception must mean "reconnect", never "stop
  listening until the next deploy".
- **Client: `lib/events.ts`.** `useLiveEvents()` is mounted once, in
  `components/Layout.tsx` — the one component mounted exactly once for the
  signed-in app — and opens one `EventSource('/api/events')` per tab.
  `EventSource`'s own retry is the reconnect. It **invalidates, never
  patches**: `episode_state` marks `HOME_QUERY_KEY`, the show's detail query
  and (for an admin, the only one who can see it) the acquisition status stale;
  `art` marks the show's detail query stale; an unknown kind marks nothing, so
  a third kind does not make an old client refetch the world. Keys collect for
  300 ms and go out once, because a `compute_wants` tick writes a dozen state
  changes and a nightly enrichment hundreds; whatever is still collecting is
  flushed rather than dropped when the stream pauses or the shell unmounts. A
  hidden tab keeps its stream for 60 s and then closes it — a browser with
  forty Arc tabs must not hold forty of a hundred streams, and the timer is
  also started at mount for a tab that was *already* hidden, since
  `visibilitychange` never fires for a state that was already true — and
  coming back re-opens it and invalidates once:
  Home plus the show *details* by predicate, never the searches that share
  the `anime` key prefix. No `EventSource` in the environment (jsdom, an old
  browser) means the hook does nothing and the intervals are all there is.

## 5b. API surface (kept current)

All routes require a session unless marked public. Errors are JSON `{"detail"}`.
Mutating requests must carry an allowed `Origin`.

| Route | Who | Purpose |
|---|---|---|
| `GET /api/health` | public | liveness |
| `GET /api/events` | any | the live event stream (M16, §5.9): `text/event-stream`, a comment line on open and every 25 s, `data:` frames of `{kind: episode_state\|art\|offline_copy, anime_id, episode_id, state, ts}` (`offline_copy`, M19: a small copy's state changed, `state` being the copy's) — ids only, no user data, no per-user filtering. `Cache-Control: no-cache, no-store, must-revalidate` and `X-Accel-Buffering: no`; Caddy proxies it with `flush_interval -1` and excludes it from `encode` (§8). 503 `too many live connections` above 100 streams per api process. Nothing depends on it: every page that reacts to an event also polls |
| `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me` | public / any | session. `login` and `me` answer `UserOut`: id, email, role, timezone, created_at, and `is_demo` — since M21 always `false`, deprecated and kept for one release so an installed app with an older client, which checks the field is a boolean, does not reject `/me` (spec FR-D5 retired 2026-11-03) |
| `GET /api/auth/options` | public | **M22** (spec FR-E1): `{password_reset_email: bool}` — whether email is configured, so the sign-in page offers "Forgot password?" or the "ask the admin" line |
| `POST /api/auth/password/forgot` | public (rate-limited per IP and per address) | **M22** (FR-E2): body `{email}` → **always 202** with the same body and headers, whether or not the account exists or is active. While email is configured, enqueues `password_reset_email {email}`, deduplicated on `sha256(email)`, for any address without control characters and with an `@` (a NUL cannot even be stored in a JSON payload); nothing is queued while email is not configured. No database lookup in the request (enumeration by timing). The job looks up the active user and ends quietly — dropping the address and its dedupe hash from its payload — when there is none or when that account was emailed a still-live link in the last 10 minutes (`RESEND_QUIET_PERIOD`); otherwise it revokes the user's earlier **self-service** links, makes the row, replaces the address in its payload with `{reset_id, ttl_minutes}` in the same transaction, and mints and sends (§7). 429 with `Retry-After` over the limit; 422 for a non-string or an address over 320 characters, whoever asks |
| `GET /api/auth/password/reset/{token}`, `POST /api/auth/password/reset/{token}` | public (rate-limited like the invite routes: their own per-IP window, `app.state.reset_rate_limiter`, `INVITE_RATE_LIMIT_PER_IP` per `LOGIN_RATE_WINDOW_SECONDS`) | **M22** (FR-E2, FR-E3): GET → `{email, expires_at}` or 404. POST `{password}`: `validate_password` first (422, the value never echoed), then a claim `UPDATE … SET used_at = now WHERE token_hash = … AND used_at IS NULL AND expires_at > now` (user active) `RETURNING user_id`; sets `password_hash` (`hash_password_async`), **deletes every session of the user**, expires other open resets, creates a session and sets the cookie, enqueues `password_changed_email` (when email is configured) → **200 `UserOut`**. Every token failure is 404 `{"detail": "This link has expired or was already used. Ask for a new one."}`. Origin required |
| `POST /api/auth/password` | any (own account; rate-limited like login: its own `LoginRateLimiter`, per IP and per account, every attempt counted) | **M22** (FR-E4): body `{current, new}` → 204; the current password is verified the way `authenticate` does — a wrong one is **400** `your current password is not right` (not 401, which would send the client to the login page); a new one failing the rule is 422; 429 with `Retry-After`. Ends every **other** session (`Session.id != current hash`; the id is put on `request.state.auth_session_id` by `deps.get_optional_user`, so the route never reads the cookie), expires the user's unused reset links, enqueues `password_changed_email` when email is configured. Origin required |
| `POST /api/invites`, `GET /api/invites`, `DELETE /api/invites/{id}` | admin | invite management. **M22** (FR-E3): `InviteCreate.send_email: bool` — for an invite bound to an address while email is configured, the row is created with an unusable placeholder hash (`unsent-` + random hex: never a SHA-256 hex digest), `invite_email {invite_id}` mints and sends, and the 201 carries `token: null, url: null, emailed: true`; otherwise exactly as before (`emailed: false`). The address is normalised first: blank or all-space is an open invite (a link), and an address to be emailed that is not one plain `local@domain` is 422 `not an email address an invite can be sent to`. `InviteOut` carries `sent_at` and `emailed` |
| `GET /api/invites/{token}`, `POST /api/invites/{token}/accept` | public (rate-limited) | invite flow |
| `GET /api/users`, `PATCH /api/users/{id}` | admin | user management (zero-admin guard). The PATCH body takes `is_active` and `role`, both carrying the self-lockout and last-admin guards (M16's third field went with the demo account in M21, spec FR-D5 retired) |
| `POST /api/users/{id}/password-reset` | admin | **M22** (FR-E3): body `{deliver: link\|email (default link), expires_in_hours: 1..72 (default 24)}` → `{url, expires_at, emailed}`. `link` → **201** with the URL, shown once; `email` → **202** with `url: null` (the `password_reset_email` job for that reset row, payload `{reset_id, ttl_minutes}`), or 409 `email is not configured`; 409 `this account is deactivated`; 404 unknown. Either way the user's other unused links die. `UserAdminOut` (the listing and the PATCH answer) carries `last_reset_sent_at`. Origin required |
| `GET /api/admin/email`, `POST /api/admin/email/test` | admin | **M22** (FR-E1, `api/admin_email.py`): GET → `{configured, host, port, tls, from}`, never the password; POST queues an `email_test` job (one attempt, deduplicated per admin) that sends the test message to the calling admin's own address → 202 `{job_id}` (409 `email is not configured`). Origin required on the POST |
| `PATCH /api/users/me` | any | change own timezone (IANA, validated) |
| `POST /api/jobs`, `GET /api/jobs`, `GET /api/jobs/{id}` | admin | job queue; the listing takes `status=`, `type=`, `limit=` (≤ 200), `offset=`, newest id first; **M22** (FR-D6): `stuck=1` (§2 "Job control"), `POST` accepts only `manual_enqueue` types (else 422 "not a job that can be queued by hand"), `JobOut` carries `stop_requested_at` and `stop_requested_by`, and since T12b `stop_requested_by_email`, `releasable` (the release rule's own function, against this request's heartbeat) and `release_opens_at` (stop + 60 s, or null) — on the list, the detail and every action's answer; `log_tail` only in `GET /api/jobs/{id}` (`JobDetailOut`); a recurring type queued by hand dedupes on its type; and `GET /api/jobs/summary` adds `paused_types` |
| `GET /api/jobs/summary` | admin | `{by_status: {pending, running, done, failed, cancelled}, by_type_pending: {type: count}, worker: {heartbeat_at, alive}}` — `alive` is the heartbeat file younger than 90 s, the same decision the container healthcheck makes; **M22**: also `paused_types` |
| `POST /api/jobs/{id}/retry`, `POST /api/jobs/{id}/cancel` | admin | 200 `JobOut`. Retry: `failed`/`cancelled` → `pending`, `attempts` 0, `run_after` now, lock and finish timestamps cleared, `last_error` kept. Cancel: `pending` → `cancelled`. 409 for any other status (a `running` job cannot be stopped safely), 404 unknown. **M22**: a running job is stopped with `…/stop` below, not cancel |
| `POST /api/jobs/{id}/stop`, `POST /api/jobs/{id}/release`, `POST /api/jobs/{id}/run-now` | admin | **M22** (FR-D6, §2 "Job control"). Stop: pending → cancelled (200 `JobOut`); running `interrupt` type → stop requested (**202**); a running `never` type → the request is kept and 409 with the reason sentence plus "You may release it if it has not finished in 60 s.". Release body `{then: requeue\|cancel}`: only for a running job with a stale heartbeat or a stop older than 60 s, else 409. Release `cancel` marks the row for its type's stop cleanup, which the worker runs. Run now: pending only (checked before the pause), `run_after = now`, `priority = min(priority, 1)`; 409 when the type is paused. 404 unknown. Origin required |
| `GET /api/jobs/types`, `PUT`/`DELETE /api/jobs/types/{type}/pause`, `POST /api/jobs/recurring/{type}/run` | admin | **M22** (FR-D6): per type the policy (`label`, `group`, `stop`, `stop_reason`, `stop_cleanup`, `pausable`, `pause_warning`, `pause_refusal`, `recurring {priority, schedule}`, `manual_enqueue`, `release_warning` — non-null for every type since T12b), `paused`, `paused_at`, pending and running counts, `last_run {status, finished_at}`, `next_run_at` (from `worker.schedule.json`, null when missing). Pause/unpause → 204, idempotent; refused for a type whose policy is not `pausable`, 404 unknown type. Recurring run → 202 `RecurringRunOut` when it queued a new row, 200 with `already_queued` or `already_running` when one was there (deduplicated on the type), 409 when not recurring or paused. Origin required on the writes |
| `GET /api/settings`, `PUT /api/settings` | admin | the rules editor (FR-D2, FR-T5): `{values, defaults, overrides[{anime_id, title, preferred_groups, resolution}]}` for every `DEFAULT_SETTINGS` key. PUT takes a partial object of those keys and writes only what it names; 422 `{detail: [{loc: ["body", key], msg, type}]}` for an unknown key or a refused value (resolutions ∈ 2160p/1080p/720p/480p and fallback ≠ preferred — enforced only when the patch names one of the two, so a hand-edited collision does not block unrelated edits — N 0..10, K 0..50, G and D 0..365, ≤ 20 groups of ≤ 64 chars de-duplicated case-insensitively, languages 2–8 lowercase letters/dashes). Writing `acquisition_paused` goes through the same `set_paused` the pause button uses, and clearing it enqueues `compute_wants` in the same transaction, so unpausing from the editor and from the button do the same thing. Overrides are **editable** since M16 (the two routes below); listing them here is what makes the global rules page honest about the shows that do not follow it. `min_free_gb` is FR-T6's storage floor: whole GB, 0..1000, 0 turning the guard off; validated and clamped at the same ceiling the reader uses, so what the panel accepts and what acquisition acts on cannot differ. `slot_cap_k` is FR-A10's K: 0..50, 0 meaning no cap, clamped at the same ceiling for the same reason. M21: `demand_max_open` 0..20, 0 meaning no cap (FR-A14), and `batch_sweep_dry_run` (bool, FR-T1's leftover sweep) |
| `PUT /api/settings/overrides/{anime_id}`, `DELETE /api/settings/overrides/{anime_id}` | admin | the per-show override editor (FR-A3, FR-D2, M16). PUT body `{preferred_groups: string[] | null, resolution: string | null}` (declared, `extra="forbid"`), answering the `OverrideOut` written — `{anime_id, title, preferred_groups, resolution}` — or **`null` when it named neither field**, which is a *deletion*: an empty stored row would read as a show not following the global rules while following them exactly. Same validators as the global keys (`settings.validate_override`, pure: ≤ 20 groups of ≤ 64 chars de-duplicated case-insensitively, resolution ∈ 2160p/1080p/720p/480p), same 422 shape `{detail: [{loc: ["body", field], msg, type}]}`, 404 `anime not found` for an id no `anime` row answers to. DELETE is 204 whether or not there was a row and does *not* require the show to exist — an override outliving its show is exactly the one an admin needs to remove. One INFO line per change with the previous value, like every other `settings` write. **Nothing is enqueued**: the ranker reads the row when it searches, so the next search uses the new rule and nothing already downloading is disturbed — the same promise the rules editor makes about the global keys (only *clearing the pause* queues a `compute_wants`) |
| `GET /api/anime/search?q=&page=` | any | **local hits first, then the live search** (§5.0): cached rows matching every word of `q` in a title or synonym, ordered exact/prefix title → followed → popularity, capped at 20 and merged on `page=1` only; the live results follow, de-duplicated by internal id, and are cached. `page`/`has_next` describe the live half. Local hits with the catalogue down is a 200; 502 only when the local half is empty *and* upstream failed. Each `AnimeSummary` carries `cover_large_url` (nullable) beside `cover_url`, so a card prefers the sharp key art and falls back, plus `popularity` and `average_score` (both nullable; real summary columns, straight off the search — `average_score` is 0–100 whichever source answered, MAL's 0–10 scaled on the way in), plus `genres[]`, `banner_url`, `backdrop_url` (TMDB's 16:9 backdrop, which the heroes and 16:9 cards prefer — §5.8) and `studio` — **read off the cached row, not the search payload**: AniList's search fragment does not carry them, so they are empty/null on a show no detail fetch has reached and fill in the moment one does. They are deliberately *not* in the summary write path; a search payload's empty genres would otherwise blank them (cache rule 2) |
| `GET /api/catalog/status` | admin | source health and breaker state |
| `GET /api/catalogue/offline` | admin | offline-catalogue import status (M15.5, §5.0a): `{sources: [{source, version, imported_at, rows, checksum}] (newest first), stale, anime_rows, id_rows}`. `stale` is manami's alone — the id map without the titles is not a catalogue — and is true when it has never been imported or is older than `OFFLINE_CATALOGUE_STALE_DAYS`. Reads three counts and nothing else; the import itself is a job |
| `GET /api/mal/status`, `POST /api/mal/link`, `GET /api/mal/callback`, `DELETE /api/mal/link`, `POST /api/mal/import`, `POST /api/mal/push`, `GET /api/mal/log`, `POST /api/mal/log/{id}/revert` | any (own account) | MAL link, import, push pending, write log, revert. The revert writes `updated_by=arc`, `mal_dirty=true` and stamps `activated_at` if null (FR-A9: it is FR-M7's third user-originated event), on the entry it recreates as well as the one it edits |
| `GET /api/recs`, `POST /api/recs/runs` | any (own runs) | recommendations (FR-R1…FR-R5): GET returns `{run, remaining_today, limit_per_day, configured}` with the newest run (`RecRunOut` = `{id, prompt, created_at, model, candidate_count, picks[{anime, case}], continuations[{anime, because}]}`), plus `chain: [{provider, model, available}]` **for admins only** (the field is absent for everyone else); POST `{prompt}` (trimmed, ≤ 300 chars) creates one → 201 `RecRunOut` `{id, prompt, created_at, model, candidate_count, picks[{anime, case}], continuations[{anime, because}]}`. 429 `{detail, retry_after_seconds}` + `Retry-After` at 10 runs/24 h; 503 unconfigured or refused; 502 upstream; 409 empty pool |
| `GET /api/anime/{id}` | any | (internal id) `AnimeDetail` + `anilist_id`, `mal_id`, `source`; `list_entry.mal_sync` state and, on this endpoint only, `list_entry.waiting` / `waiting_reason` (`slot` \| `paused` \| `held`) / `fetching_count` / `slot_cap` — FR-A10's picture of the caller, from `wants.slot_view(session, user_id, settings=…)`, computed only when the entry is watching/planned and stored nowhere; `relations[]` carry `id` (internal, null when Arc has no row yet) plus `anilist_id`/`mal_id`, and — for the relations Arc *has* cached — `cover_url`, `cover_large_url`, `episodes`, `season_year` for M15's franchise rail (all null when the row is not cached; nothing is fetched to fill them, and `format` comes from the stored relation blob so it is present either way). Resolved in one query over named columns, not one per relation; episodes carry `air_at_estimated`: summary + synopsis, genres, studio, `credits[]` (`{role, name}`, studio first — M15's "Made by" block; one row long on a MAL-sourced show), `cover_large_url` (nullable key art), `banner_url` and `backdrop_url` (the hero prefers the second), `tmdb_mapped` (whether the offline cross-id map reaches this show on TMDB — §5.8: not a promise of pictures, but what separates "the stills are on their way", since opening the page queues the enrichment, from "there are none to come"; since 2026-09-17 it is read only by the client's still-poll gate — the episode rows no longer say anything out loud, they fall back to the show's backdrop and then its key visual), relations, `next_airing`, `list_entry`, `episode_count`, `episodes[]` (id, number, title, `still_url` (nullable), air_at, aired, state, `watched` and `watched_source` — FR-W5: watched is `number <= list_entry.progress` **or** a completed `watch_progress` row of the caller's, and the source says which (`arc` \| `progress` \| null) so the client offers "Unwatch" only where there is a row to clear), plus `search` = `{at, forms, results, next_at} \| null` — FR-A7's search summary (2026-09-14), sent only while the episode is `wanted`/`searching`/`unavailable` and only once a search has run, with `next_at` read from the pending `search_release` job's `run_after` in the same per-page pass as the torrents, renditions and transcode jobs (`api/episode_extras.py`, one query for the whole list) because FR-A6's retry schedule is a job row and not a column). Each episode's `offline` carries its small copy as `OfflineOut` (FR-P6, M19 — `null` unless the episode is `ready`; built from the same `episode_extras` pass: the `offline_copies` rows, the latest `offline_encode` job of those queued/preparing, and which episodes still have a `media_files` row — three queries for the page, no N+1 — and sent the same way on `GET /api/home` rows and `/play`'s episode; `unavailable` there means no copy and no source row). The episode's `release` carries `batch: true` when it is one selected file of a pack (FR-A11), and its `download_progress` is then **that file's** and not the pack's: the same `episode_extras` pass resolves a batch-backed episode through the `torrent_files` row that still claims it (one more query for the whole list, never one per episode), so the group and the title a row shows are the pack's — true of every episode in it — and the flag is what keeps the client from rendering them as a release of this one. A claim given back (cancelled, rejected, swept) stops answering for the episode at once, leaving its own `torrents` row, if it ever had one, to answer for it. `trip_limits` = `{max_episodes, copy_estimate_bytes}` (the `trip_max_episodes` setting, 1..50, and the server's estimate of one trip copy — see `GET /api/trips`; every caller — FR-A12, so the trip stepper knows the cap and what fits without the admin-only settings route). `trip` is the caller's active trip on this show (`active_trip(user, anime)`), or null. And `sample` is **always null** since M21 (FR-A8 retired; the field is kept one release for cached clients and goes with the sample code — until M21 it was the caller's own live "try episode 1" want, `{episode_id, episode_number, requested_at, state}`), and — **for an admin only** — `override` = this show's per-show rule override (`OverrideOut`, null for everybody else and for a show on the global rules; M16). It rides on this payload rather than a route of its own so the show page's editor costs no second round trip: one `settings` lookup, only for the reader who can act on it, and `read_override`'s title comes off the identity map because `ensure_anime` has already loaded the row. Each episode carries `fetchable` (M20 T5, FR-A14; since M21 simply aired ∧ not ready, always false on a `ready` or un-aired row) and `demanded` (M21: the caller has an open demand on it). M21 adds `demand` = `{open, max, refusal: {code, message} \| null}` — the caller's open demands, `demand_max_open`, and the refusal any click on the page would get now (paused, held, at the cap) — and `rewatch` = `{started_at, position, finished_in_pass, total} \| null` (FR-W7); the watched fields come from `rewatch.watch_view()`, so in an open pass they are the pass's. **M22** (FR-A17): each episode carries `kept` (the caller has an open keep on it), and the payload carries `keep` = `{open, max, refusal: {code, message} \| null}`, the keep counterpart of `demand` |
| `POST /api/anime/{id}/refresh` | admin | enqueue `catalog_refresh` for this show (deduped per anime id) |
| `POST /api/anime/{id}/sample` | any | **410 since M21** (FR-A8 retired 2026-11-03, folded into the demand). Until then: "try episode 1" (FR-A8): wants the show's lowest-numbered episode as a sample, with **no list change and no MAL write** → 202 `SampleOut` = `{episode_id, episode_number, requested_at, state}` — `state` is the episode's state *after* the call, because the route starts the search itself through the reconciler's shared `start_search()` (with the `UNAVAILABLE_RETRY` gate skipped) and also enqueues `compute_wants` for everything else. It queues the show's **TMDB enrichment** too (§5.8), so the episode's still arrives with the episode rather than with the nightly sweep. A **dormant** watching/planned entry (FR-A9) is no longer refused — it has no window, so "the next episodes are fetched automatically" would be false — and no entry of any status is activated by a sample: one episode is what was asked for. Idempotent: with a sample already live it answers that one and writes nothing, and pressing it after a stale drop (FR-T2) clears that drop. 404 unknown anime; 409 with the reason as plain English — "this show has no episodes yet", "episode 1 has not aired yet", "you are already following this show; the next episodes are fetched automatically" |
| `PUT /api/anime/{id}/pin`, `DELETE /api/anime/{id}/pin` | any | "Keep files" (FR-T8, M20 T8): pin or unpin the show for the caller (`show_pins`, §4). 204 either way, idempotent (a second pin is the same row, an unpin of an unpinned show is a no-op); nothing is fetched. 404 unknown anime. The caller's own pin is `pinned` on `GET /api/anime/{id}`; every pin with its bytes is `pinned[]` on `GET /api/retention/disk` (admin) |
| `DELETE /api/anime/{id}/sample` | any | (kept while sample rows remain, M21) cancel it: every live sample want of the caller on this show is **dropped** (`sample cancelled`) rather than deleted, so retention keeps its grace anchor, and the route releases the episode to `not_wanted` through the reconciler's shared `release_if_unwanted()` unless somebody else still wants it (`compute_wants` is enqueued as well). 204; 404 when there is no live sample (a second press, or one FR-T2 already closed) |
| `PUT /api/list/{anime_id}`, `DELETE /api/list/{anime_id}`, `GET /api/list?status=` | any | list states; PUT sets `updated_by=arc`, `mal_dirty=true` and **stamps `activated_at` if it is null** — the PUT *is* FR-A9's touch, including one that re-sends the status the show already has, which is what the Show page's "Fetch this show" button sends; `completed` sets progress to episode count; `score: null` clears. Rows are `{anime: AnimeSummary, entry}`, so each carries `cover_large_url`, `genres[]`, `banner_url`, `backdrop_url` and `studio` (M15: My List credits the studio per row). Every `ListEntryOut` carries `activated_at` and a derived `dormant: bool` (null stamp **and** the show not `RELEASING`), which is what the Show page's note and My List's "imported" badge read |
| `GET /api/schedule?year=&season=` | any | cache-only season grid: on a browse 7 undated days (0 = Monday in the user's timezone); on the current season 7–13 days each with a local `date` (Monday of this week to today + 6) holding only the shows airing that date (any season, via `airing_between`; `last_episode` when two of a show's air that date), finished shows only on dates an episode of theirs aired and otherwise in `ended`, not-yet-started ones in `unscheduled` with `starts_on` (2026-10-04); entries with local time, next episode, `following`; movies/OVAs/specials/music and rows with no known air time in `unscheduled`; `prev`/`next` season refs. Each entry also carries `watched` (`bool | null`) — FR-W5 for the episode `next_episode` names, and **only** where `next_at` is already past (`api/schedule.watched_marks`, owner 2026-09-17): an upcoming slot sends null, so Home's appointment card cannot draw a tick beside a broadcast that has not happened. Three extra queries, and only when at least one slot has aired. `prev`/`next` season refs. The **current** season's grid also holds every weekly-format show with an air time on its dates, whatever season it is tagged with (a two-cour show, a long-runner) — flagged `carried_over` so the card can name the season it started in; a prev/next view is exactly the shows of that season and carries none (§5.0) |
| `GET /api/home` | any | `continue_watching` (started ≥ 30 s and short of the completion mark and of the last three minutes; episode `ready` **or** held on the caller's device — a delivered, unreleased `trip_episodes` row of their own trip, which sets the row's `on_device`; newest first, max 20), `ready_to_watch` (episodes in state `ready` on a watching/planned/**on-hold** list, with no `watch_progress` row past `RESUME_MIN_S` = 10 s and none completed, and a number above the entry's progress — FR-W5 read backwards; ordered by `renditions.ready_at DESC NULLS LAST, episodes.id DESC`, max `READY_LIMIT` = 20; **any air date**, which is the point: it was the client filtering `new_this_week` until 2026-09-17, so a ready episode of a show that stopped airing a fortnight ago could not reach the page; since M21 also the ready episodes of a show in an open rewatch pass — any list status, not finished in the pass nor started since it began, the show leaving the list branch — and ready unwatched episodes the viewer holds a live want on, listed or not, all in one newest-file-first order (§5.4a); rows of a show in a pass carry the pass's `watched`; and for a show in the caller's open pass `continue_watching` keeps only positions written since `started_at`, so a pre-pass partial is on `ready_to_watch` and never on both; every episode row — `continue_watching`, `ready_to_watch` and `new_this_week` — carries `in_rewatch` (M21 T10: the caller has an open pass on the show, from the passes the route already loads, no query of its own), which puts a small "Rewatch" label on the Continue watching and Ready to watch tiles), `behind` (watching shows with aired episodes above progress, newest first), `new_this_week` (episodes of watching/planned shows aired in the last 7 days, max 50). Every row's `EpisodeOut` carries FR-W5's `watched`/`watched_source`, from one extra `list_progress_for` query over the page's shows plus the completions of the `new_this_week` episodes — which is why an imported list with no completion rows still ticks (the This-week shelf shows that tick and no acquisition state at all). Every row embeds an `AnimeSummary` and an `EpisodeOut`, so the hero's `backdrop_url`/`banner_url`, the shelves' `studio`/`genres[]`/`cover_large_url` and the Up Next tiles' `still_url` all arrive in this one call (M15). Every visit also queues, cheaply and deduped, the art the page found missing: a full enrichment for the shelf cards with no still and an art-only one for the season shows with no `backdrop_url` (§5.8). Since M16 it also answers `failures` (FR-W6, §5.4b): the caller's **own** stopped episodes (a live want on an episode that is `failed` or `unavailable`) and their own failed `mal_write_log` rows, newest first across both, capped at 20 — two queries plus the transcode-job lookup only where something is `failed`, each row a `key` + `AnimeSummary` + one trimmed sentence rather than an `EpisodeOut`. Here rather than on a route of its own so §5.9's invalidation of this query carries it. **M22** (additive and optional; the orchestrator's call on the owner's delegation, spec FR-W1): `arriving` = `[{anime, episode: {id, number, title}, state, progress, seeders, demanded, kept}]` — the episodes the caller has a live want on (`dropped_at` null, any kind) whose episode is `wanted`/`searching` (and has aired, by `catalog.airing.has_aired`), `downloading`, or `downloaded`/`matching`/`matched`/`preparing`; never `ready`, `failed`, `unavailable` or `not_wanted`, never another user's want (`services/catalog/arriving.py`). `state` is the episode's own; `progress` is the download's (the file's own for a pack, as `/play`'s `pending`) while downloading, the transcode job's while `preparing`, else null; `seeders` the release's while downloading, else null (shown to any signed-in user, as on `/play` and the show page). Ordered downloading by progress desc (null last), then preparing likewise, then searching, ties by episode id; at most `ARRIVING_LIMIT` = 12. `demanded`/`kept` and `demand` = `{open, max}`, `keep` = `{open, max}` come from `open_demands` / `open_keeps` (the one definition of each) and `demand_max_open` / `keep_max_open` (0 = no cap). The arriving episodes join the page's one `episode_extras` lookup, so the panel costs one wants query, one sibling query only when a searching row is on hand, and the two open-sets and two settings reads — no N+1, and no write: nothing stamped, nothing queued. For Home's Arriving now panel; an older client ignores them |
| `POST /api/catalog/season-sweep` | admin | enqueue the season pre-cache now (deduped) |
| `GET /api/review?state=&limit=`, `GET /api/review/summary` | any | match-review queue: files below the auto-link threshold with top candidates and reasons; paths relative to `DATA_DIR`, never absolute. Each item may carry `suggestion` = `{anime_id, anime, episode_number, reason, confidence: high\|medium\|low, model, created_at, error}` (FR-L5; when `error` is set the rest may be null and the client shows "no suggestion: &lt;error&gt;"). The page carries `suggestions_enabled` = `LLM_MATCH_SUGGESTIONS` **and** a configured provider chain. Since M21 the summary is `{pending, packs}`: `packs` counts pending pack picks for an admin, 0 for anyone else |
| `GET /api/review/packs`, `POST /api/review/packs/{id}/pick`, `POST /api/review/packs/{id}/dismiss` | admin | M21 (FR-A4, FR-D4; §5.2 step 4): the season packs waiting for a person's file pick — `[{id, anime, episode: {id, number, title}, reason, title, candidates: [{file_index, path, size, parsed_number}], created_at}]`, oldest first, paths relative to the pack, never absolute. `pick` body `{file_index}` → **204**; under the want lock, 409 `{detail: {code, message}}` with `pick_resolved` (a second pick), `acquisition_paused`, `storage_held`, `pack_not_waiting`, `not_wanted` (no live want) or `episode_moved_on`, 422 `not_a_candidate`; then claims the file, re-selects and starts the pack, the episode → `downloading`. `dismiss` → **204** (409 `pick_resolved`): the pack's `unreadable` tombstone, deleted with its files by `qbit_forget_pack`, FR-A6's daily retry. 404 for an unknown id. No LLM suggestion is shown or applied. Origin required |
| `POST /api/review/{id}/confirm`, `…/ignore`, `…/reopen`, `GET …/search?q=` | any | resolve a file: link to (anime, episode) creating the episode row if needed; ignore; reopen an ignored one; search the catalogue for another title. Confirm is unaffected by any suggestion — it reads only its body |
| `POST /api/review/{id}/suggest` | any | ask a model which candidate this file is (FR-L5) → 202 `{job_id, status: "pending"}`, enqueuing `llm_suggest_match` with `force` (deduped per file). 404 unknown; 409 unless the file is `pending`; 503 `Suggestions are not enabled` when the flag is off or no provider is configured. **Never links anything** — the answer is stored for the queue to show |
| `GET`/`HEAD /media/{id}/index.m3u8`, `/media/{id}/{init.mp4\|seg_NNNNN.m4s\|video.m3u8\|subs.m3u8\|sub_NNNNN.vtt}` | any (session cookie) | HLS delivery from `DATA_DIR/renditions/<id>/`; name validated by regex (a name with `/` is a 422 too), path built from the id; 404 unless the episode is `ready`; playlist `no-cache`, init/segments `immutable` + ETag/304; Range → 206/416 (Starlette native). For a remux (M20): `index.m3u8` is a generated master (video + default WebVTT subtitle rendition), `subs.m3u8` and `sub_NNNNN.vtt` (`text/vtt`, `no-cache` + ETag/304) are generated from `subs.vtt`; 404 for a rendition without a text track (§5.4a) |
| `GET`/`HEAD /media/{id}/episode.mp4` | any | The whole ready episode as one MP4 (FR-S7): `init.mp4` + segments in playlist order, concatenated on the fly; parts checked like segments; 404 unless `ready` and every part is present and plain; `private, no-cache` + strong ETag over all parts/304; single Range → 206, multi-range → 200, JSON 400/416; `If-Range` honoured; `Content-Disposition: attachment` named from the database (§5.4a). Parts come from `video.m3u8` for a remux; a remux with a text track is **404 with a reason** (M20, Q7) |
| `GET`/`HEAD /media/{id}/offline.mp4` | any | The small offline copy (FR-P6, M19 T1) from `DATA_DIR/offline/<id>.mp4`: 404 unless its `offline_copies` row is `ready`, `copies.may_fetch_copy` agrees (a `ready` episode: anyone; a non-ready trip episode: only a user holding a `pending`/`delivered` trip row on it — M19 T4), and the file is a plain file inside `offline/` (a symlink is refused); `video/mp4`, `private, no-cache`, strong ETag `"<size hex>-<mtime_ns hex>"` (the row's `etag`)/304, Range → 206, JSON 400/416, `If-Range` (a mismatch answers 200 with the whole file), `Content-Disposition: attachment` named like `episode.mp4`'s. Touches `last_served_at` at most hourly (§5.4a) |
| `POST /api/episodes/{id}/offline` | any | "Keep offline" asks for the small copy (FR-P6): **202 `OfflineOut`** = `{state: none\|queued\|preparing\|available\|failed\|unavailable, progress: 0..1 \| null (while queued/preparing), size: bytes \| null (once available), url: "/media/{id}/offline.mp4" \| null (once available), codecs: "avc1.640028" \| "hvc1.1.6.L120.B0" \| … \| null, sha256: 64 hex \| null (once available, when the copy has one — owner 2026-10-30)}` (the RFC 6381 string by codec and height, `copies.codec_string`, §5.3b). Queues `offline_encode` (deduped per episode, priority 520) and writes the `offline_copies` row as `queued` unless a matching ready copy exists (then `available`, nothing queued) or one is already queued/preparing. **409** when no usable copy can be made now — `{"detail": "source_gone"}` (the episode is ready but its source is not on disk and no copy is made or on its way) or `{"detail": "storage_held"}` (the data volume is under its FR-T6 floor) — and **429 `{"detail": "copy_queue_full"}`** when the caller has 10 copies queued or being made or the host has 30 (trip copies not counted); on all three the device takes `download_url`. `request_copy` locks the episode row `FOR UPDATE` against retention's deletion. 404 `episode not found or not ready` for an unknown or not-`ready` episode. **M22** (FR-A17): unchanged — a not-ready episode is still 404 and nothing is written; the keep has its own `…/keep` routes, because the installed client re-sends this POST by itself |
| `POST /api/anime/{id}/trip` | any | FR-A12, M19 T3: body `{count, device_id}` (strict int; the starting device's v4 UUID, 422 otherwise — owner 2026-10-30) → **201 `TripOut`** = `{id, anime_id, anime_title, first_number, last_number, count, state, created_at, deadline_at, device_id (null for an unclaimed trip made before 2026-10-30; on every `TripOut`), episodes: [{episode_id, number, phase: searching\|downloading\|preparing\|available\|delivered\|expired\|unavailable\|waiting_space, progress, size, delivered, url: "/media/{eid}/offline.mp4" \| null (the copy is `ready` and phase is `available`/`delivered`)}]}`. 409 `trip_active` / `storage_held`; 422 `count_out_of_range` (1..`trip_max_episodes`) / `nothing_aired`; 404 unknown anime. Writes trip, rows, wants; starts searches (160) and queues copies at once; never writes a list entry or MAL (§5.4e) |
| `GET /api/episodes/{id}/releases`, `GET /api/trips/{id}/releases` | any; an episode the caller has a live want on (else 404 `not_wanted`) / the caller's own active trip (404 `trip_not_found`, 409 `trip_not_active`) | FR-A13 (§5.1a "Manual release choice"): **200 `ReleasesOut`** = `{scope, scope_id, number, candidates[{id, title, group, resolution, size, seeders, leechers, kind: single\|batch, trusted, covers: int[]\|null, acceptable, reason, current}], current: {title, kind, state, progress, manual}\|null, cached, searched_seconds_ago}`. Searches Nyaa in the request, at most once a minute per caller and scope (the remembered list otherwise); 502 `nyaa_unavailable`. Errors here and below are `{"detail": {"code", "message"}}` |
| `POST /api/episodes/{id}/release`, `POST /api/trips/{id}/release` | as above | FR-A13: body exactly one of `{candidate_id}` (from the caller's last list; else 422 `unknown_candidate`) or `{link}` (magnet, or an `https` nyaa.si / `NYAA_URL`-host `/view/<id>` or `/download/<id>.torrent`; else 422 `host_not_allowed`/`bad_link`; a magnet not in the pool 422 `magnet_unknown`) → **202 `ReleaseChosenOut`** = `{title, kind, info_hash, episodes[{episode_id, number, state}]}`. Replaces the running download (single cancelled via `qbit_cancel`, pack claim released via `qbit_reselect`) and takes the release through the existing add paths (a pack: `_take_batch`, only the caller's wanted files). 409 `storage_held`, `acquisition_paused`, `packs_off`, `busy`, `already_arrived`, `nothing_to_fetch`; 422 `pack_selects_nothing` (the pack is deleted while stopped), `already_tried`, `already_downloading`, `wrong_episode`; 503 `qbit_unavailable`. A refusal rolls everything back. `EpisodeOut.wanted_by_me` and `ReleaseOut.manual` feed the show page |
| `GET /api/trips` | any | the caller's active trips as `list[TripOut]`, oldest first (`created_at`, then id), `[]` for none — any number, one per show (owner, 2026-10-28; it replaced `GET /api/trips/current`). The copy estimate rides on the show payload's `trip_limits.copy_estimate_bytes` only (`trips.estimate.copy_estimate_bytes`: the median `size` of the newest 20 `ready` `offline_copies` whose `settings_key` is the current settings' and language rules' — a copy keyed by its rendition's own languages does not count, which only narrows the sample — else `FALLBACK_COPY_BYTES` = 260 000 000). The show payload carries the caller's active trip **on that show** as `trip`, and every `EpisodeOut` carries `trip_only` (one grouped query per page, every caller). Each `TripEpisodeOut` carries `sha256` (owner 2026-10-30) beside `etag` and `size`: the copy's SHA-256 whenever `url` is set and the copy has one, else null |
| `DELETE /api/trips/{id}` | owner only (anybody else's or an unknown id: 404 `trip not found`) | cancel (§5.4e) → 204; a cancelled trip again → 204; a finished/expired one → 409 `trip_not_active` |
| `POST /api/trips/{id}/episodes/{eid}/delivered` | owner only (anybody else's trip, an unknown id or an episode not in the trip: 404) | M19 T4: body `{etag?, device_id?, sha256?, size?, variant?: "small" | "full"}` (absent variant = small; a `full` confirmation's `etag`, `sha256` and `size` are ignored, so neither the ETag rule nor the hash check applies to it; a null `sha256` is "unknown", never a mismatch; etag ≤ 200 chars, extra keys 422; `device_id` a v4 UUID else 422; `sha256` 64 hex either case, `size` 0..2^40, else 422) → **204**; **409 `trip_other_device`** when the trip records another device (or the caller names none); an unclaimed trip is claimed by the device named (2026-10-30). **409 `copy_mismatch`** (owner 2026-10-30) when the copy is `ready` and `size` differs from it, or `sha256` differs from its hash — nothing changes, the claim included; without them the length check stands; a `variant: "full"` confirmation (the device kept the full-size file instead) is not compared at all. The device holds the copy: a `pending` row (or an `expired` one of an active trip) goes `delivered`; a `cancelled` row or an ended trip's `expired` row only gets `delivered_at` (no fetch right back); `delivered_at` stamped first time and again after a release (`released_at` cleared); a differing ETag logged; queues `compute_wants` on a change and, once the trip is no longer active (this confirmation finished it, or it ended before), `offline_settle` for each of its episodes at +1 h; repeats are no-ops (§5.4e part 2) |
| `DELETE /api/trips/{id}/episodes/{eid}/delivered` | owner only (404 as above) | M19 T4, query `device_id?` (v4 UUID else 422; 409 `trip_other_device` as above, never claims) → **204**: the device deleted its copy; stamps `released_at` on a delivered row, which puts the episode back in the caller's window from the next reconciliation (M20 T4: a delivered, unreleased episode is skipped); idempotent |
| `POST /api/trips/{id}/episodes/{eid}/again` | owner only (404 as above) | M19 T4, optional body `{device_id?}` (409 `trip_other_device` and claim as on `…/delivered`) → **200 `TripOut`**: a `delivered`/`expired` row back to `pending` (`delivered_at`/`released_at` cleared, `available_at` = now if the copy is on disk), `compute_wants` queued; a pending row unchanged; **409 `trip_not_active`** once the trip ended |
| `GET /api/episodes/{id}/offline` | any | the same `OfflineOut`, read-only — what a device polls while `preparing`. `unavailable` when there is no copy and no source on disk; `failed` for a queued/preparing row with no live job; 404 as above. The job lookup reads only live (pending/running) `offline_encode` rows, and only for queued/preparing copies. |
| `POST /api/episodes/{id}/keep` | any | **M22** (FR-A17, §5.1a "M22 kept episodes", `api/keeps.py`): the Download press on an episode the server lacks — the only request that makes a keep. **202 `KeepOut`** `{state: 'fetching', episode_state, progress: 0..1 \| null, seeders \| null}`; **200** `{state: 'ready', episode_state: 'ready'}` when the episode is ready (before the press or by the time the want lock is taken) — nothing written, the device asks `POST …/offline` for the copy; **409** `{detail: {code, message}}` with `not_aired`, `keep_cap` (plus `open[]`, `[{episode_id, anime_id, title, number}]`), `acquisition_paused` or `storage_held`, nothing written. A press on an already-open keep is idempotent: `kept_at` restamped at most once an hour, no search, no job (only the first press, or one after the keep ended, raises the search with `retry_now`). 404 `episode not found or not kept` for an unknown episode. Origin required |
| `GET /api/episodes/{id}/keep` | any (own keep) | **M22**: the caller's own open keep as `KeepOut` — `fetching`, or `ready` once the episode is (until a device of theirs reports it). Read-only: never restamps, searches or queues; safe to poll. 404 `episode not found or not kept` for an unknown episode or when the caller has no open keep on it |
| `DELETE /api/episodes/{id}/keep` | any (own keep) | **M22** (FR-A17): withdraw the caller's keep — `kept_at = NULL`; unless a demand, a trip or the user's window still wants the episode the row is shelved as withdrawn at once and the episode is released or its download cancelled when nobody else wants it; `compute_wants` queued. **204**, idempotent; another user's keep is never touched. 404 for an unknown episode. Origin required |
| `GET /api/episodes/{id}/play` | any | `PlayInfo`: episode (the same `EpisodeOut` the show page renders, so `title`, `still_url` and FR-W5's `watched`/`watched_source` come with it), anime (an `AnimeSummary`, so `cover_large_url` too), playlist URL, rendition duration, `resume_position` (10 s < pos < 95 %, not completed), `resume_at` (the row's `updated_at`, null with no row; 2026-10-08), previous/next refs with `ready` and `fetchable` (M20 T4; since M21 aired ∧ not ready ∧ no page-level refusal, so it agrees with `demand`; false for a ready neighbour; worked out only when a neighbour is not ready and never while the opened episode is pending, since the pending player polls this route), `offline_only` (false), `pending` (null), `subtitles` (`{lang}` when the rendition has a text track, else null; M20 T3, FR-S10), `next_season` (2026-10-18, FR-S5 item 3: `{anime_id, title, episode: EpisodeRef, list_state: active|dormant|absent, aired}` — set only when there is no following row, the show is finished there (number ≥ the stated count when there is one, whatever the status; `FINISHED` when there is none), and a `SEQUEL` relation resolves to a row in Arc whose format is `TV`, `TV_SHORT` or `ONA` (in that order, then earliest `season_year`; a `MOVIE`/`SPECIAL`/`OVA`/`MUSIC` or unstated format is never offered; a self-relation is ignored; `services/catalog/sequels.py`); the episode is the sequel's lowest number ≥ 1; `title` is `preferred_title`; `list_state` is `dormant` only for an untouched **watching/planned** entry — any other status is `active`, so the press never writes a completed/on-hold/dropped entry (a `PUT {}` would raise a completed entry's progress and queue a MAL write); `episode.fetchable` is aired ∧ not ready ∧ no page-level refusal whatever the entry (M21; M20 judged it on the window the press would give the entry); during a rewatch pass the press carries the rewatch on to the sequel when its entry has progress > 0 or is completed, writing nothing, and is otherwise the normal press (FR-W7, M21) — `next_season.rewatch_carry: true` tells the client to `PUT /api/anime/{anime_id}/rewatch` instead of any list write, whatever `list_state` says; `aired` is false for a `NOT_YET_RELEASED` sequel or an episode 1 `is_aired` rejects, so the client says "hasn't aired yet"; rule in `services/playback/next_season.py`). **Not worked out while the opened episode is pending or playing from its download** (FR-P8 — the poll would pay a plan each time), so a last episode watched as it downloads gets the offer only once it is ready. The client's press (one `useNextSeasonPress` in `PlayerView`, shared by the end overlay and the Next glyph): active + ready → navigate; otherwise `PUT /api/list/{anime_id}` (`{status: "watching"}` for absent, `{}` for dormant), then `POST /demand` for a not-ready episode and navigate with `{demanded: true}` — two calls, so no wait for `compute_wants`. **Since M21** (§5.4a) 404 only for an unknown or un-aired episode: any aired not-ready episode the caller has no want on answers `pending` with `demanded: false` (the player then demands it once), and `pending` carries `note` (`PLAYS_WHEN_DOWNLOADED_MESSAGE` for a pack-backed, live-refused or MP4 source) and `awaiting_pick` (§5.2 step 4). Before M21: 404 for a non-`ready` episode — except (M19 T4) a trip episode on which the caller holds a `pending`/`delivered` row: then `playlist_url: null`, `offline_only: true`, `duration` = the caller's last reported one (else 0); and (M20 T4, FR-A14) an episode the caller has a live want on: then `playlist_url: null`, `pending: {state, progress, seeders}` (the release's progress — a pack's own file — and Nyaa seeders, null before there is a release), `duration` as for `offline_only`. A **demanded** want is checked first and answers `pending` even when the caller's device holds the trip copy ("watch it on the Mac"); then the trip branch; then any other live want. **While the episode plays from its download** (M20 T6, FR-P8: a live want, and `live_serve.live_servable` accepts its `live/<id>/`): `playlist_url` is the same `/media/{id}/index.m3u8`, `live: {front_seconds, expected_duration, download_progress, seeders, ended}` (from the `remux_live` payload; `ended` once ffmpeg wrote `ENDLIST`), `pending: null`, `duration` = `expected_duration`, `subtitles: {lang}` when the live remux extracts a track |
| `POST /api/episodes/{id}/demand` | any | M20 T4 (FR-A14), **rewritten for M21**: press play on **any aired** not-ready episode of any show → **202 `{state, live, message}`** (M20 T6: for a downloading single, `qbit_sequential` + `remux_live` are queued without any matcher or catalogue call — the job gates; `live` is false with `message` "This episode will play when its download finishes." when the newest live remux of this download refused, or for a batch; true otherwise — optimistic until the job has looked; a running or finished live remux is not re-queued). **409** `{detail: {code, message}}` with `not_aired`, `demand_cap` (plus `open: [{episode_id, anime_id, title, number}]`, the caller's open demands; a press on an episode already demanded restamps it and never counts), `acquisition_paused` or `storage_held` (the last two only while the episode still needs fetching). 404 unknown episode. A `ready` episode answers 202 `{state: ready}` and writes nothing. Otherwise, under the shared wants lock (the cap counted under it), upserts the want with `demanded_at`, starts/raises the search to priority 100, `qbit_top` if downloading, queues `compute_wants` (§5.1a "M21"). Origin required |
| `DELETE /api/episodes/{id}/demand` | any (own demand) | M21 (FR-A14, owner-accepted 2026-11-03): withdraw the caller's demand — `demanded_at = NULL`, `compute_wants` queued; the row then lives or ends as an ordinary want. **204**, idempotent (no demand → 204). Origin required |
| `PUT /api/anime/{id}/rewatch`, `DELETE /api/anime/{id}/rewatch` | any (own pass) | M21 (FR-W7): PUT opens a rewatch pass on the show → **200 `RewatchOut`** `{started_at, position, finished_in_pass, total}` (idempotent: an open pass is answered as is), queues `compute_wants`; DELETE ends the open pass with `end_reason = off` → **204** (none open → 204). 404 unknown show; allowed on any show with an aired episode, whatever the list status — **409** with a sentence when the show has none. Writes nothing to `list_entries` or MAL. Origin required |
| `PUT /api/devices/{device_id}/holdings` | any | M20 T4 (FR-A15): body `{episode_ids: [id…]}` **or** (owner 2026-10-30) `{episodes: [{episode_id, etag?, size?, sha256?, variant?: "small" | "full"}…]}` — exactly one of the two (else 422), ≤ 500, extra keys 422, `sha256` 64 hex — **replaces** that device's set → **204**; the per-episode detail is stored on `device_holdings` (lower-case hash). `device_id` must parse as a version-4 UUID (else 422) and is stored canonical, so two spellings are one device; ids naming no episode are dropped; the user's rows older than 14 days are purged and at most 10 devices kept (oldest report evicted); a change queues `compute_wants`. Then, in the same transaction and for the `episodes` shape only, a `delivered`, unreleased row of an active trip recorded to **this** device whose episode the report leaves out is re-pended (§5.4e Lost copies; an entry of either variant counts as held; not for a watched episode, a confirmation under 5 min old or a report at the 500 cap). Origin required |
| `POST /api/devices/{device_id}/report` | any | owner 2026-10-30: the device's download-manager event log for the operator, body `{events: [{at (ISO 8601), kind (`^[A-Za-z0-9_.:-]{1,64}$`), episode_id?, detail?: object with no NUL in any string or key}]}` (≤ 500 events, extra keys 422) → **204**; **413 `report_too_large`** over 256 KiB of body — a larger `Content-Length` is refused unread and the stream is cut off at the cap, both before anything parses it (the route reads the body itself and validates with `ReportIn.model_validate_json`); `device_id` a v4 UUID else 422. Stored as sent in `device_reports` (§4), pruned on insert to the newest 20 per device and 10 devices per user; never acted on; read with `arc.cli device-report`. Origin required |
| `POST /api/progress` | any | upsert watch progress (also accepts `text/plain` beacons; Origin still required); ≥ 90 % → completed (sticky, `completed_at` once); **every** report stamps `activated_at` on an existing entry if it is null (FR-A9: Play is a touch, from the first report rather than the one that crosses 90 %; it never creates an entry); newly completed → list progress raised if higher (`updated_by=arc`, `mal_dirty=true`; a Watching entry is created if none, activated), the entry auto-completed when that advance reaches the episode count of a FINISHED show (FR-W5), then `compute_wants` enqueued. **M21** (§5.5 step 6): every crossing that passes the duration guard stamps `finished_at`, every report moves the caller's walk (`compute_wants` when it is new or moved), and in a rewatch pass the list entry and MAL are not touched at all (no activation, no advance, no auto-complete); `ProgressOut` gains `rewatching` and `rewatch_ended` |
| `POST`/`DELETE /api/episodes/{id}/watched` | any | manual mark / un-mark (FR-W3, FR-W5). POST is FR-S4's own path with `force_complete`: it writes the episode's completion row, raises `list_entries.progress` to its number **if lower** (`updated_by=arc`, `mal_dirty`, one `progress` write log row with cause `watch`, never lowering), writes **no** rows for the episodes below it, and auto-completes the entry when the advance reaches the episode count of a FINISHED show, whatever status it had (a second `status` row, same push). DELETE clears the completion row and its `completed_at`, keeps the position, and — when `list_entries.progress` **equals** this episode's number — lowers it to N−1 with `updated_by=arc`, `mal_dirty`, `activated_at` stamped, a queued `compute_wants` and one `progress` write log row with cause **`manual`** carrying the previous value: the only lowering progress write Arc sends, and only because a person pressed it (owner, 2026-09-13, superseding the 2026-09-07 clarification). Above the progress it clears the row alone; below it nothing moves. The status is never rolled back. Never creates a list entry. Answers `ProgressOut` with `list_progress` set when the number moved. **M21**: POST also stamps `finished_at` and DELETE clears it; in a rewatch pass POST stamps `finished_at` only and DELETE clears the pass's `finished_at` only (when `>= started_at`) and sets `unmarked_at` — neither touches the list entry or MAL (FR-W7) |
| `GET /api/progress/completed?episode_ids=…` | any (own rows) | FR-S9 item 9 (owner, 2026-10-08): `{completed: [{episode_id, completed_at}]}` — the caller's own `watch_progress` rows with `completed` among the ids (`completed_at`, or `updated_at` for a row older than that column; **since M21** the rows with `completed OR finished_at IS NOT NULL`, `completed_at` = `greatest(completed_at, finished_at)`, so a pass completion reaches the device), ordered by id; an unknown id or a list-only watched episode is simply absent. 1..200 repeated `episode_ids` (each 1..2⁶³−1), else 422. A read: no writes. The device marks its copies watched from it (§5.4d "Catching up") |
| `POST /api/sync` | any (own records) | replay what the device recorded offline (FR-S8, §5.4c). Body `{user_id, sent_at, items: [{client_id, kind: position\|completion\|unmark, episode_id, at, position_s?, duration_s?}]}` (≤ 200, 422 above); 409 `these records belong to another account` unless `user_id` is the caller. Every `at` is shifted by the device's skew (`now − sent_at`) and clamped to the last 30 days. Answers `{results: [{client_id, status: applied\|stale\|rejected\|retry, reason}]}` in item order; one bad item (even a non-object) is `rejected`, an item that failed to apply is `retry`, never a failed batch. Every item goes through `record_progress` / `unmark_watched`, the online path's own functions, so MAL writes are the same logged, user-originated ones. Origin required like every POST |
| `POST /api/episodes/{id}/transcode?force=&mode=` | admin | enqueue a remux or a transcode: retry a `failed`/`matched` episode, or redo a `ready` one with `force=true` (409 otherwise). `mode=remux\|transcode` (M20; anything else 422); no mode means `transcode` with `force` (the burn-in re-encode it always was) and `remux` without. Returns the `JobOut` (202; a dedupe hit returns the queued row) |
| `GET /api/retention/preview`, `POST /api/retention/sweep`, `POST /api/episodes/{id}/delete-files` | admin | what the next sweep would delete (reasons, bytes); run it now; delete one episode's files (404 unknown, 409 while in flight). Each preview row carries `torrents[]` (hashes that would go **with their data** — always empty for a batch-backed episode, since a pack belongs to no episode and deleting it by hash would take other episodes' bytes) and `torrent_files` (how many pack claims the deletion would give back: 1 for an episode a pack is holding, 0 otherwise — the row and the pack both survive, FR-A11). The Storage tab adds them up into one line, "N batch file claims released". Since M21 the preview also carries `leftover_files[]` (`{path, bytes, torrent_id, reason}`), `leftover_bytes`, `batch_sweep_dry_run` (effective: the setting or `RETENTION_DRY_RUN`) and `leftover_checked` (§5.7 "Leftover pack files"); the leftover half asks qBittorrent within the status probe's budget, and a client that does not answer, or lists nothing, gives an empty list with `leftover_checked: false` |
| `GET /api/retention/disk` | admin | `{data_dir: {total, used, free}, retained: {sources, renditions, offline_bytes, total}, episodes_retained}` (`offline_bytes`, M19: the small copies, `SUM(offline_copies.size)` over ready rows) — `shutil.disk_usage` on `DATA_DIR` (the nearest existing parent when it has not been created yet; the GET never creates it) beside Arc's own share, from the same `retained_usage` the acquisition status reports |
| `POST /api/acquisition/pause`, `POST /api/acquisition/resume`, `GET /api/acquisition/status` | admin | pause/resume acquisition (settings key `acquisition_paused`; while paused `compute_wants` does nothing and `search_release` requeues itself without touching Nyaa or qBittorrent; `poll_qbit` keeps ingesting); status shows `paused`, active wants, searching, downloading, `retained_bytes`, plus (2026-09-13) `storage_held`/`free_bytes`/`min_free_bytes` — FR-T6's guard, read from the same measurement and the same `storage_hold` rule the guard itself uses, with an unmeasurable path reading as zeros and *not* held — `dormant_entries`, the count of `watching`/`planned` entries with `activated_at IS NULL` whose show is not `RELEASING` (FR-A9), and `waiting_shows`/`slot_cap_k` — FR-A10's cap, the (user, show) pairs it is holding back right now and K itself, counted by the reconciler's own `wants.slot_totals(session)` (one pass over every list, K returned with the count) so the panel cannot disagree with the next tick. No upstream call |
| `POST /api/episodes/{id}/search`, `POST /api/acquisition/compute-wants`, `POST /api/acquisition/poll`, `GET /api/acquisition/wants` | admin | trigger a release search / the wants reconciler / a qBittorrent poll (all deduped, 202); list active wants for debugging |
| `GET /api/acquisition/qbit` | admin | `{reachable, version, error, torrents[{hash, name, state, progress, size, dlspeed, upspeed, episode_id, kind, wanted_bytes}]}`. The only route that calls qBittorrent inside a request (`app/version` + `torrents/info?category=arc`, read-only, `asyncio.timeout` bounding the **whole probe** at 5 s — the client logs in and retries a 403 once, so a per-request budget would be six of them) and the only one that **never fails**: down, wrong password or unconfigured is `reachable: false` with the reason in `error`, because that is the answer the admin came for. `episode_id` comes from Arc's `torrents` rows, not from the client's tags — and so do `kind` (`single`/`batch`, null for a torrent Arc has no row for) and `wanted_bytes` (the files Arc asked for, recorded at pick time; null for a single, whose wanted bytes are its whole payload). A batch's `episode_id` is always null, which is why `kind` is worth sending: it is what tells an admin that a row belonging to no episode is a pack rather than somebody's own download. `size` needs no adjustment for one — `torrents/info`'s `size` is already the **selected** files' — and `total_size` is deliberately on no API at all, because a pack's payload is not a figure any rule, log or reservation may read (FR-A11) |

## 6. External integrations

| Service | Auth | Rate/limits | Notes |
|---|---|---|---|
| AniList GraphQL `https://graphql.anilist.co` (`ANILIST_URL`, overridable for tests) | none | documented 90 req/min, enforced ~30/min; client paces requests (`ANILIST_MIN_INTERVAL_MS`, default 700), honours `X-RateLimit-Remaining`/`Retry-After`, retries 429 once and 5xx twice | Queries: `SEARCH` (summary fields only; upsert never sets `refreshed_at`), `MEDIA_BY_ID` (full detail + first aired and upcoming schedule pages + relations + studio + `staff(sort: RELEVANCE, perPage: 12)` and `streamingEpisodes` for M15's credits and episode stills — detail-only, so a search page and a season sweep never pay for them), then `AIRED_SCHEDULE_PAGE` follow-ups while `hasNextPage` (cap 20 pages / 2000 episodes, logged if hit). A 429 without `Retry-After` waits 3 s (60 s is only the ceiling for a sent header). **Interactive calls do not wait on 429**: the app's catalogue is built with `wait_on_rate_limit=False` (`create_catalog`), so a 429 on a search or a show page raises `SourceRateLimited` at once and falls straight through to MAL/offline instead of holding the request open — and, being a burst limit rather than an outage, it leaves the breaker closed, only noting a per-client "rate-limited until" so the next interactive call inside the window skips AniList without a request. The worker's `catalog_for()` keeps the wait. Detail is served from cache when `refreshed_at` < 24 h; unreachable AniList with nothing cached → 502 `anilist is unavailable`. |
| MAL API v2 `https://api.myanimelist.net/v2` | reads: `X-MAL-CLIENT-ID` header only; writes (M9): OAuth 2.0 PKCE (plain), client id + secret in env | modest | Catalogue fallback (read): `anime?q=`, `anime/{id}?fields=…`, `anime/season/{year}/{season}`; broadcast weekday/time used to synthesise episode air dates. List sync (M9): `users/@me/animelist`, `anime/{id}/my_list_status` (PATCH/DELETE). Tokens encrypted with Fernet key from env. |
| Nyaa RSS `https://nyaa.si/?page=rss&q=…&c=1_2&f=0` (`NYAA_URL`) | none | ≤1 req/2 s (asyncio-paced), 10-min cache per query, 20 s timeout, one retry, ≤20 requests per episode | `c=1_2` = Anime English-translated. Up to **10** query forms per episode, in order: romaji full title, english full title, then the **`SxxEyy` form of both titles** — `<season-stripped base> S<kk>E<nn>`, the season the entry's own title names or 1, the episode padded to two digits (so `S01E1089`, never `S01E089`) — then (only for an entry whose own title names a season — **including a numbered sequel's bare trailing digit**, 2026-10-06: `nyaa.numbered_sequel` = `parser.is_numbered_sequel` over the row, so *Dagashi Kashi 2* with a `PREQUEL` edge has `anime_season` 2 and asks `Dagashi Kashi S02E03`, `Dagashi Kashi S2 - 03`, `Dagashi Kashi II - 03`, `Dagashi Kashi - 03` behind its full title, the way an explicit `Season 2` title does; the batch and absolute forms take the same base) the season-stripped base with `S<k>`, roman numeral and plain, then — only where `absolute_offset` answered **and** the season marker left a shorter base behind — the **absolute pair** `<season-stripped base> - <N+offset>` and the dashless `<base> <N+offset>` (§5.1a: SubsPlease numbered *Jujutsu Kaisen* season two 25–47, and it writes the romaji franchise name, which is why the pair sits ahead of every english form; an unmarked sequel whose base *is* its whole title gets neither form, since nine words plus a running number is a query with no answer, and only a **finished** prequel chain produces an offset at all), then the **head of the romaji title and the head of the english title** — the text in front of the first subtitle separator (`:`, ` - `, ` – `, ` — `, `~`, `〜`, counted only with whitespace on one side so `Re:Zero` stays whole), derived from the season-stripped title so a marked entry's head repeats a short form and dedupes away — then the bare `<romaji> <NN>` for an unmarked entry, then the **english** `SxxEyy` form and the english short forms, then the **symbol-stripped variants of the two full titles**, and finally **up to two synonyms** (`anime.synonyms`, season-stripped, kept only when neither the synonym nor its own head repeats a title or a head already asked for — so *Mushoku Tensei: Isekai Ittara Honki Dasu 3rd Season* earns nothing — and only when it is a *name*: two words or six characters, never a bare season marker, since the list is somebody else's free-text field and holds entries like `"Season 2"` and `"2"`). **The order is what the cap cuts**, which is the whole of its design (2026-09-14): every romaji form comes before every english one and the speculative forms come last, so a marked, subtitled title — *Kimetsu no Yaiba: Katanakaji no Sato-hen 2nd Season*, fourteen forms for ten slots — keeps all four of its romaji short forms and loses a variant instead. The **symbol-stripped variant** (`☆ ★ ♪ ♥ ! ? : ; ~ 〜 ～ · ・ — /` each become a space, the runs collapse) turns `Yarichin☆Bitch-bu - 01` into `Yarichin Bitch-bu - 01`, `Love Live! Superstar!! - 03` into `Love Live Superstar - 03` and `Fate/Zero - 12` into `Fate Zero - 12`, because Nyaa matches tokens and a symbol glued between two words makes one token out of both; it is built for the **full titles only** — a variant of an abbreviation is a guess about a guess — and the ordinary hyphen is deliberately not in the set, since it is what separates the number from the title. The set is a short, evidenced subset of the parser's own punctuation class (`_PUNCT_RE` flattens everything, because both sides of a comparison go through it and cost nothing; each character here costs a request). **A film, or an OVA/ONA the catalogue gives one episode** (`nyaa.is_single`), is a different and shorter list (2026-09-14): the **bare titles** and their symbol-stripped variants and synonyms, with no number attached to any of them — nothing on Nyaa writes `Servamp Movie: Alice in the Garden - 01`, which is why *that* film, *The Royal Tutor Movie* and *SAO the Movie: Progressive* all sat in `searching` for a day. **Head forms are not asked for an entry with a `PREQUEL` relation** (`anime.relations[].relation_type`, matched case-insensitively; no relations stored is not evidence and keeps them), because a release named by the bare head is most likely the first season and an unmarked sequel cannot be told apart from it by season agreement. ALL run and merged by info hash before ranking, because Nyaa ANDs every word and groups name shows by neither the whole title nor the same language: `Mushoku Tensei III: Isekai…` vs `Mushoku Tensei S3`, and `Rakudai Kenja no Gakuin Musou: Nidome no Tensei, S-Rank Cheat Majutsushi Bouken-roku` vs `Rakudai Kenja no Gakuin Musou`. The `SxxEyy` forms are third and fourth because a show whose groups name it that way has *nothing* under the dash forms (`One-Room TA - 01` → 0 results, `One-Room TA S01E01` → the seven ToonsHub singles), and they need no `PREQUEL` gate: built from the base rather than the head, a subtitled sequel is asked for by its whole name, and where the base is bare the form carries the season explicitly. Ten is the ceiling (ten paced requests, 2 s apart — it rose 8 → 10 for the symbol variants, which sit behind their own form and would otherwise push a marked entry's english short forms off the end); the dedupe keeps a typical show at three or four. The broad head form is safe only because of the filter below — never weaken it. **A finished show that found too little is asked again by group** (2026-09-18). The RSS feed **cannot be paged**: `&p=2` and `&p=3` answer byte for byte what `&p=1` answers, and so do `s=`/`o=` — only the HTML listing paginates, verified against the live feed. So the 75 newest matches of a form are all a form can ever see, and for a finished show whose franchise kept going they *are* the franchise: *Kimetsu no Yaiba* (2019, FINISHED, sequels) episode 10 came back under seven forms as 91 merged results with **no season-one single among them** — season 4, season 5, an Infinity Castle rip, remakes and batches, all correctly rejected — because season one's uploads are from 2019 and everything the franchise has done since sits in front of them. Since Nyaa ANDs every word of a query, the fix is a narrower query rather than a deeper one: `Kimetsu no Yaiba - 10 HorribleSubs` returns 30 items including the 2019 single at 5–8 seeders. So **after** the title forms have run, **only for an entry the catalogue calls `FINISHED`** (`nyaa.deep_search`; a null status reads as not-finished) and **only while the merged pool holds fewer than `ENOUGH_CANDIDATES` (3) acceptable releases**, `nyaa.group_queries` asks `<form> <group>` for the **top three title forms only** — romaji `- NN`, english `- NN`, romaji `SxxEyy`, the three shapes a group's own upload has — times the groups: `rules.preferred_groups` first (per-show override already merged by `load_rules`), then `DEEP_SEARCH_GROUPS = ("HorribleSubs", "SubsPlease", "Erai-raws")`, de-duplicated case-insensitively so a preferred SubsPlease is not asked twice. The order is **form-major** (all groups of the romaji form, then the english one, then `SxxEyy`), because the form is the stronger signal. Each narrowed form is one ordinary paced and cached RSS request; the narrowing stops at three candidates, and `MAX_REQUESTS` (20) is the ceiling on title and narrowed forms **together** — ten titles plus three forms × six groups would be 28. Narrowed forms do **not** count against `MAX_QUERIES` (that cap is the budget for ways of writing the *title*) and are counted in `Search.requests` rather than `Search.forms`, so the episode row's "N forms" keeps meaning what it has meant since M6 while `search_release`'s log line carries both. An **airing** show asks no narrowed form at all: its weekly release is inside the newest 75. The three groups are a hard-coded claim about who uploads anime and are the part of this worth revisiting; an admin's own `preferred_groups` is where a fourth name belongs. Items parsed with the same filename parser; kept only when kind=episode, episode number equal — **or equal to `N + offset` on a release that names no season at all**, the absolute rule of §5.1a, which is then dropped outright if any season-marked candidate for the same episode also survived — title ≥ 0.90 similar (asymmetric: a release title that *extends* the entry's title with tokens not in any of the entry's own titles is a different show, e.g. a subtitled sequel), season agrees (1 assumed when unmarked on either side; for a numbered sequel `anime_titles` also carries the digit-less base, and `nyaa.release_season` reads a release that writes the entry's numbered title **literally** — `Dagashi Kashi 2 - 03` — as that entry's season, gated on the base being among the titles so a relation-less entry reads exactly as before), not a remake, **at least one seeder** (`MIN_SEEDERS` = 1; zero is not a worse candidate but a file that cannot be fetched, and taking one used to put a magnet into qBittorrent that sat in `metaDL` for hours), and **the info hash has no `torrents` row at all** — any episode, any state, because a row means Arc already tried that release and it did not produce the episode (§5.1a). **A batch is never picked by the ordinary path** (FR-A4; the one exception is asked for explicitly and is at the end of this cell): a release whose name carries an episode range (`01 ~ 12`, `01-02`, `E01-E12`) or a batch marker (`BATCH`, `Season Pack`, or a `Complete` that names no single episode) parses as kind=batch (§5.2a) and is rejected by the filter before its episode number is even compared, so the ranker never sees one — a batch's low end *is* the number Arc asked for, which is how 6.3 GB of *Dagashi Kashi* season 2 was fetched for two wanted episodes. **A single is filtered differently** (2026-09-14, the other half of the film fix), and in three parts. The release must **say what it is** — the parser's `movie` or `special` (`SINGLE_KINDS`) — because "names no episode" was the first version of this test and it accepted three whole-series Blu-ray packs as films: `[Judas] Sword Art Online [BD 1080p]` carries no number, no range and no batch marker, and it is 20 GB of the franchise. Its title must reach 0.90 under the **strict** comparison, which scores a release that names *less* than the entry with `token_sort_ratio` and forgives only the type word itself (`TYPE_WORDS` — the parser strips a trailing `Movie` from the title it reports while the catalogue keeps it): `kizumonogatari` is a subset of all three parts of *Kizumonogatari* and used to score 1.00 against every one of them. And the **year**, when both sides have one, must agree within one — a franchise reboot carries the original's name exactly, a December premiere is a January disc — with a missing year on either side counting as *no evidence rather than agreement*, which is why the strict title rule is unconditional rather than a fallback. It is then episode 1, the row the catalogue holds for it. A numbered release under a one-episode entry is refused unless the parser read it as the film itself (`[SubsPlease] Yuru Camp - 01` is not *Yuru Camp Specials*), a creditless opening is still ignored, and a batch is still a batch. The cost, stated rather than hidden: a BD rip that names nothing but the franchise (`[Coalgirls] Kizumonogatari [BD 1080p]`) is refused, because nothing in its name distinguishes it from a series pack — a missing file is visible and fixable, the wrong film plays as though it were right. Every rejection is logged with the sentence it was rejected by. Ranked: **a dub below every subbed candidate** (FR-A3, 2026-09-14: `ParsedName.dubbed`, and it sorts ahead of all four rules because a dubbed release is not a worse copy of the episode but the episode in the wrong language; it is a ranking and not a filter, so a dub is still chosen when nothing else was found, with a log line saying so), then preferred groups > preferred/fallback resolution > seeders > trusted; per-show overrides in `settings` key `override:anime:<id>`. **A finished show with no acceptable single at all is offered batch candidates** (FR-A4 amendment + FR-A11, owner 2026-09-18). "Never fetch whole seasons" is a statement about *bytes*, not about torrents, and for a show that finished airing years ago the only seeded releases are often batches: *Kimetsu no Yaiba* episode 10 came back under seven title forms and six group-narrowed ones with no season-one single among them and several complete-season packs. So where a **finished** show's search ends with **no acceptable single at all**, the pack is **asked for**: `nyaa.batch_queries` adds up to three numberless forms — `<romaji base>`, `<romaji base> BATCH`, `<english base> BATCH` — deduplicated against what has already been asked, counted in `Search.requests` and never in `Search.forms`, inside the same 20-request ceiling and always **last**, after the narrowing has had the budget — except for a trip on a finished show, which asks them **first** (§5.1a, trip packs). (Corrected 2026-09-18: re-reading the merged pool found nothing, because every query form carries the episode number and no batch name does — *One Week Friends* episode 3 returned 16 results and 0 batches against the live feed, *Chivalry of a Failed Knight* 13 and 0, *Dagashi Kashi 2* 10 and 0; *Kimetsu no Yaiba* episode 10 only appeared to work because `10` is a token of `1080p`.) Then `nyaa.filter_items(…, batches=True, only_batches=True)` reads the whole pool and `rank(…, wanted_numbers=…)` orders them by dub, then by how many of the show's currently wanted episodes the release's span covers, then by FR-A3's four rules; they land in `Search.batches`, which is a list of candidates and not a decision. `acceptable`'s `batches` argument defaults to **false**, so every path written before FR-A11 rejects every batch exactly as it did; with it on, a range must cover the episode (or `number + offset` under §5.1a's absolute rule, on the same four conditions a single needs), a pack naming **no** range at all is a candidate whose coverage its file list settles rather than its name, the season must agree, the title must reach the threshold, a dub is ranked rather than filtered, and a film or one-episode entry gets none of it. `NyaaClient.torrent_file(url)` fetches one `.torrent` — paced like a search, never cached, the URL **and the URL the answer came from** must be on nyaa's own host (redirects are followed, so where Arc asked is not the whole story), the `Content-Length` and the body ≤ `MAX_TORRENT_BYTES` (1 MiB) and bencoded (`d`), else `NyaaUnavailable`. The query forms and the filter are pinned offline by `tests/fixtures/query_corpus.txt` — one block per real production case: the entry, the episode, the forms that must be built, the forms that must **not** be, and real release names that must be accepted and rejected, as a single (`accept`/`reject`) and as a batch (`batch_accept`/`batch_reject`) (§10). |
| qBittorrent Web API (`QBIT_URL`, `QBIT_USER`, `QBIT_PASS`, `QBIT_CATEGORY`=arc, `QBIT_DOWNLOADS_PATH`=/data/downloads container-side) | cookie login, re-login on 403 | n/a | `torrents/add` (magnet, category, savepath `<downloads>/<episode id>`; handles 4.x `Ok.` and 5.x JSON/409-duplicate dialects idempotently), `torrents/info?category=arc`, `torrents/files`, `torrents/filePrio`, `torrents/start`, `torrents/bottomPrio`/`torrents/topPrio` (a trip's torrent to the back and back again, FR-A12; 409 = queueing off, not an error), `torrents/delete` (Arc category only), `app/setPreferences` (seeding **and queue** policy applied at worker start and daily: ratio limit 0 with action Stop, seeding time 0, upload cap `QBIT_UPLOAD_LIMIT_KIB`, plus `queueing_enabled`, `max_active_downloads` = `QBIT_MAX_ACTIVE_DOWNLOADS` (8), `max_active_torrents` = `QBIT_MAX_ACTIVE_TORRENTS` (12) and `dont_count_slow_torrents` — the client's own defaults are 3 and 5, and a container restart is what loses a limit Arc did not write; the queue half is sent whatever `QBIT_SEEDING` says), `torrents/stop` (any completed torrent still seeding is stopped by `poll_qbit` unless `QBIT_SEEDING`). `dont_count_slow_torrents` carries its own thresholds — `slow_torrent_dl_rate_threshold`/`slow_torrent_ul_rate_threshold` 2 KiB/s and `slow_torrent_inactive_timer` 300 s — so a torrent stops occupying a slot only after five minutes of moving essentially nothing, and an ordinary lull costs a healthy download nothing. The queue only ever changes what *counts*: nothing is removed by it, and the stall rule of §5.1a is the only thing that gets rid of a torrent going nowhere. `torrents/info` is also read for `time_active` (the stall clock), `dlspeed`, and the four peer counts: `num_complete`/`num_incomplete` are the tracker's last scrape of the swarm, where `-1` means "not scraped yet" and is never read as zero, while `num_seeds`/`num_leechs` are only the peers connected this instant — routinely 0 on a healthy torrent, so no rule may read them as an empty swarm. **A batch is added as the `.torrent` file itself, stopped** (FR-A4's exception, FR-A11, owner 2026-09-18): `torrents/filePrio` is refused while the client has no metadata, so the magnet route has a window in which unwanted bytes arrive and the file route has none — `torrents/add` is posted as `multipart/form-data` with `torrents=("release.torrent", blob, "application/x-bittorrent")`, `savepath` `<downloads>/batch/<info hash>`, `contentLayout=Original`, `autoTMM=false` and **both** `stopped=true` and `paused=true` (5.x reads the first, 4.x the second, each ignores the other), reusing the same `_added()` + `has()` confirmation that makes a duplicate magnet add idempotent, and additionally requiring the **hash itself** to come back (in 5.x's `added_torrent_ids`, or from `has()`) because everything after the add is keyed on a string that came out of a feed. A `torrents/stop` follows the add, idempotent and deliberate: a torrent the client already holds is reported as added whatever run state it is in. Four calls serve the selection: `torrents/files?hash=` (the client's own indices, names, sizes and per-file progress — authoritative, which is why the list is read back rather than bencoded out of the `.torrent`; a row it cannot parse **raises** rather than shortening the answer, since a dropped index is one that never gets turned off and never appears in the read-back), `torrents/filePrio` (`hash`, `id` = `|`-joined indices sorted and de-duplicated, `priority` 0 = off / 1 = normal — never 6 or 7, so a batch does not jump the client's own queue ahead of everybody's singles), and `torrents/start` (5.x's name; 404 falls back once to 4.x's `torrents/resume`, exactly as `torrents/stop` falls back to `torrents/pause`) as the **last** call, after the selection has been written and verified. `MAX_TORRENT_FILES` (500) is the ceiling on a pack Arc will read a selection out of. The same four calls serve a pack for the rest of its life: `poll_qbit` reads `torrents/files` **once per in-flight batch and not at all for a settled one** (every wanted file complete and the client reporting it stopped) for the per-file progress an episode's completion is read from, and `torrents/stop` for a pack whose every wanted file is in; and the `qbit_reselect` job (§5.1a) is the only other writer — `torrents/files`, `filePrio` 0 for the rows now off then 1 for the ones now on, then exactly one of `torrents/start`, `torrents/stop` or `torrents/delete(deleteFiles=true)` per `batch.disposition()`, and nothing at all if the listing no longer matches Arc's rows. Dev compose bind-mounts the repo's `data/downloads` so the host worker sees files; first-run temporary password must be replaced with `QBIT_PASS` (see README). |
| Gemini (AI Studio) `https://generativelanguage.googleapis.com/v1beta/openai/` (`GEMINI_BASE_URL`) | `GEMINI_API_KEY` | **free tier: ~20 requests/day/model for the whole deployment** (`GenerateRequestsPerDayPerProjectPerModel-FreeTier`), plus per-minute limits; 429 and 503 "high demand" are both common, and a busy model can end a stream after one chunk | The primary provider (`RECS_PROVIDER=gemini`). `RECS_MODEL` lists several models tried in turn — extra daily quota rather than better answers; 3.5 leads because it was the most *available* when measured. Python SDK `openai` (3.11); streamed chat completions, `response_format` json_schema, `reasoning_effort: low`. Reasoning tokens come out of `max_tokens` (16000). A daily-quota 429 puts that model on cooldown until 08:00 UTC. |
| OpenRouter `https://openrouter.ai/api/v1` (`OPENROUTER_BASE_URL`) | `OPENROUTER_API_KEY` | per account, paid | The fallback (`RECS_FALLBACK_PROVIDER=openrouter`), used once every Gemini model is spent for the day — it is the thing that still works when the free tier does not. Same code path; `RECS_FALLBACK_MODEL` is a `vendor/model` slug. Sends `HTTP-Referer`/`X-Title` for attribution. |
| Anthropic API | `ANTHROPIC_API_KEY` | n/a | Selectable as either chain end (`RECS_PROVIDER` or `RECS_FALLBACK_PROVIDER` = `anthropic`, `RECS_MODEL=claude-opus-5`). Python SDK `anthropic` (1.4.0); `client.beta.messages.stream` with adaptive thinking, `output_config.format` JSON schema, `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`). Also M13's match suggestions, whatever the recs provider is. |
| Offline catalogue (M15.5, **implemented — import, search, filename matching, id mapping and season seeding; TMDB follows**): manami `anime-offline-database` weekly release (`anime-offline-database.jsonl.zst`, ≈ 6 MB / 62 MB raw, 41,537 entries) + Fribb `anime-lists` (`anime-list-full.json`, ≈ 7.5 MB, 32,281 mappable entries) | none | one download each per week (Monday 03:30 UTC), 60 s timeouts, streamed to disk | Loaded by `import_offline_catalogue` into `offline_anime` and `offline_ids` (replace-on-import in one transaction; manami's release tag and Fribb's ETag stored in `offline_imports`, and a matching sha256 skips the work). Decompressed with the stdlib `compression.zstd` — no dependency. One source failing keeps its own rows and does not stop the other. `GET /api/catalogue/offline` reports version, age and counts; `arc.cli import-catalogue` runs it now. It **is** the first stop for search (§5.0, behind the cached rows and ahead of the live page), for filename matching (§5.2a, ahead of the live catalogue search), and for cross-id mapping (AniList ↔ MAL, filled into the cache upsert and into `catalog_reconcile` with no network); and it seeds the season when both live sources fail (FR-C7). Hits are materialised as `anime` rows written as the weakest source, so a live payload overwrites everything they wrote. The TMDB ids it also carries (series + season) are bullet 4. |
| TMDB `https://api.themoviedb.org/3` (M15.5, **implemented**) | `TMDB_API_KEY` (free, v3, sent as `api_key=`) | ~50 req/s; the client paces at 4 req/s, one process-wide breaker on 429/5xx/401, two retries on 5xx | Nightly `tmdb_enrich_all` (04:10 UTC; watched shows in full — on a list, with playback progress, or holding a ready episode — then this and next season's shows art-only, most popular first) + on-demand from `catalog_refresh` and from `GET /api/home` (full, for the shelf cards missing a still; art-only for the hero's pool), reached by id through `offline_ids` (§5.0a). Three calls per full enrichment and one per art-only one: `/tv/{id}` (or `/movie/{id}`), `/tv/{id}/season/{n}`, `/tv/{id}/aggregate_credits`. Fills `backdrop_url` and `banner_url` (backdrop w1280), `cover_large_url` (poster w780), `episodes.still_url` (w300) / `title`, and `credits` — only where they are null, and never a column AniList filled (cache rule 3, §5.8); `backdrop_url` is the exception, TMDB's own column, written whenever its answer differs from what is stored. Season from `offline_ids.tmdb_season`, else the year + episode-count heuristic; no plausible season means art only. `/api/health` publishes `tmdb_enabled` and the Home footer carries TMDB's attribution line. |

## 7. Security

- Cookie sessions (`arc_session`, HttpOnly, SameSite=Lax, Secure in prod,
  30-day sliding TTL re-issued to the browser when the server extends it;
  token stored as sha256 hash, deleted on logout, purged hourly by the
  worker). CSRF: every mutating `/api/*` request must carry an
  `Origin` (or `Referer`) matching `PUBLIC_URL` or, in dev, localhost:5173/8000;
  otherwise 403. Argon2id hashes; unknown emails run a dummy verify so timing
  does not reveal existence. Login rate-limited per IP (10/15 min) and per
  email (5/15 min) and on the public invite routes (20/15 min per IP),
  in-process (M11 may move it to Postgres). Behind Caddy, uvicorn trusts
  `X-Forwarded-For` only from the compose network CIDR (never `*`, which
  would let clients spoof their IP), runs a single worker until the limiter
  is shared, and has its access log off (invite tokens are path segments;
  Caddy redacts `/api/*` URIs in its log). Argon2 runs in a thread, not on
  the event loop. `/docs`, `/redoc`, `/openapi.json` are disabled in prod.
  The last active admin cannot be deactivated or demoted.
- Invite tokens: random 32 bytes, stored hashed, 7-day default expiry (max 30
  days), single use enforced by `UPDATE … WHERE used_at IS NULL`; revoke sets
  `expires_at = now()`. Accept creates a `user`-role account and logs in.
- **Password reset tokens (M22, spec FR-E2, FR-E3)** follow the invite's
  discipline: 32 random bytes from `generate_token`, only `hash_token`
  stored (`password_resets.token_hash`), single use by a claim `UPDATE …
  RETURNING`, every failure a 404. Lifetimes: 60 minutes for a self-service
  link (`PASSWORD_RESET_TTL_MINUTES`), 24 hours by default for an admin's
  (1..72). **No raw token is ever stored — not in a row, not in the job
  queue: the email job mints it.** Each email job (`password_reset_email`,
  `invite_email`) loads its row; does nothing if `sent_at` is set; otherwise
  mints a token, writes only its hash and commits; sends; stamps `sent_at`.
  A self-service job (`{email}`) first looks up the active account and
  locks its row (`FOR UPDATE`, so two jobs for one account check, revoke
  and insert one after the other); none, or one emailed a live link in the
  last 10 minutes or holding an unsent one made in that time (another job
  is minting, sending or retrying it): ends quietly, the address never
  logged. Otherwise it revokes its earlier self-service links, makes the
  row and, in the same transaction, swaps the address in its own payload
  for `{reset_id, ttl_minutes}` (`merge_payload` and `drop_payload_keys`;
  an id, never a token), so a retry sends for the same row and never needs
  the address again; the dedupe hash goes when the send succeeds (a job
  that fails for good keeps it). Every mint restarts the row's lifetime
  from now (`ttl_minutes`), so a send retried after the first lifetime ran
  out still delivers a link that works as long as the email says; a
  revoked, used or sent row is never minted again. The four email types
  (`password_reset_email`, `invite_email`, `password_changed_email`,
  `email_test`; `services/email/names.py`, priority 10, five attempts, the
  test one) are `interrupt` and pausable in the job policy, group Accounts:
  a stop at any step leaves at most one usable link and no half-written row.
  A retry after a failed send mints a fresh token, so at most one link per
  row is live and an undelivered one is dead. A reset deletes **every**
  session of the user (`services/auth/sessions.py::delete_user_sessions
  (except_id)`), a change every other one; both end sessions by `user_id`,
  so they will cover any later session kind (M23). `POST
  /api/auth/password/forgot` always enqueues and always answers 202 with the
  same body — no lookup in the request — so neither body, status nor timing
  says whether an account exists. Rate limits (in-process, like login's):
  forgot 5 per IP and 3 per address per hour (`RESET_RATE_LIMIT_PER_IP`,
  `RESET_RATE_LIMIT_PER_EMAIL`), the reset routes like the invite routes,
  change password like login. Tokens never reach a log: Caddy's redaction
  regexp gains `/reset-password/<token>` and `/api/auth/password/reset/<token>`
  beside the invite and MAL-callback URIs, and `core/logging.py`'s access-line
  filter covers the same paths, as does the job log tail's redaction — one
  shared pattern, `core/logging.py::SECRET_URL`, which also covers the
  `/invite/<token>` page an invite email links to. The Referer is the
  other way a token leaves: Caddy serves `Referrer-Policy: no-referrer` on
  `/invite/*` and `/reset-password/*` (so nothing those pages load names
  them) and deletes `request>headers>Referer` from its access log (§8). SMTP credentials are `SecretStr` and never
  logged; `GET /api/admin/email` never returns the password.
- All `/api` and `/media` routes require a session; admin routes check role.
- The live event stream (`GET /api/events`, §5.9) is no exception: it takes
  `CurrentUser` and answers 401 without a cookie. It is a GET, so the origin
  check — which guards mutations — does not look at it, and it needs nothing
  from it: the payloads carry ids and nothing else, so there is nothing on the
  stream a signed-in client could not already ask for by id, and nothing
  identifying any user. Not cacheable (`no-cache, no-store,
  must-revalidate`), capped at 100 streams per process, and the listening
  connection uses the same DSN as the engine.
- MAL tokens and any stored secrets encrypted at rest; app secrets via env.
- Media directories not served statically; paths derived from ids, never
  from user input.
- The device id a client sends (`PUT /api/devices/{device_id}/holdings`, M20)
  is a **label, never a path**: it is parsed as a UUIDv4 and stored in its
  canonical form in `device_holdings.device_id`, and nothing builds a file
  name, directory or URL from it. It identifies a device only within the
  caller's own rows (the key includes `user_id`).
- **The live directory** (`DATA_DIR/live/<episode id>/`, M20 T6, §5.3d) has
  the renditions' discipline. The router derives it from the id; a symlink at
  `live/` or `live/<id>` is a 404; files are named only from the closed
  vocabulary and opened relative to the directory with `O_NOFOLLOW` (a link
  inside is a 404 and is never listed in a re-emitted playlist);
  `owner.json`, `remux.json` and `_work/` are not in the vocabulary (422).
  ffmpeg's playlist is never served as written. The live remux reads its
  source through `O_RDONLY|O_NOFOLLOW` at a path built from the episode's own
  save directory and qBittorrent's file name, resolved and refused unless it
  lies inside `downloads/<id>/`, and never past the hash-checked front. The
  directory is inside retention's `allowed_roots` and is swept, a link
  unlinked rather than followed.
  `LIVE_DIR` itself (`DATA_DIR/live`) is resolved in `config.py` like the
  other roots, so a `live` root that is itself a symlink is followed —
  accepted, the same as `renditions/`, `downloads/` and `offline/`.
- qBittorrent Web UI bound to the internal Docker network only.

## 8. Deployment

`deploy/docker-compose.yml` services (all `restart: unless-stopped`,
json-file logs 20 MB × 5, healthchecks: api via `/api/health`, worker via
`python -m arc.worker --check` on a heartbeat file the scheduler rewrites
every 30 s, qbittorrent via its WebUI, caddy via its admin API, backup via
dump freshness; `depends_on` uses `service_healthy`):

- `caddy` — image `arc-web` built from `client/Dockerfile` (node build stage
  → SPA baked into the Caddy image, no host Node needed); TLS via Let's
  Encrypt; security headers (HSTS only over https, nosniff, referrer
  policy, frame deny, `Server` stripped); `/assets/*` cached a day,
  `index.html` no-cache; proxies `/api` and `/media` to `api` with Range
  passed through. `/api/events` (§5.9) is its own, more specific `handle`
  with `flush_interval -1` so frames are written straight through, and it is
  excluded from `encode` by a named matcher (`@compressible not path
  /api/events`): `text/event-stream` is inside Caddy's default encode match
  list, and a compressor on a response that never ends is exactly where
  "encode it" and "send it now" are in tension. Both are belt and braces —
  Caddy infers the flush interval for event streams itself — and both are
  spelled out because the failure is silent: a page that looks configured and
  updates only on reload. Validate a change to either with the `caddy
  validate` line at the top of `deploy/Caddyfile`. Its access log's
  `request>uri` redaction covers the invite page and API, the MAL callback
  and, since M22, `/reset-password/<token>` and
  `/api/auth/password/reset/<token>` (§7); since M22 T5's fix round it also
  deletes the `Referer` header from every access line, and the site sends
  `Referrer-Policy: no-referrer` on `/invite/*` and `/reset-password/*`
  (two disjoint matchers, `strict-origin-when-cross-origin` everywhere
  else). The pattern is case-insensitive (`(?i)`; the client's router
  matches `/Invite/<t>` too, as does the app's own `SECRET_URL`). A global
  options block applies the same two filters to Caddy's default logger
  (`log default`, JSON on stderr as before), which is where its *error*
  lines go (`http.log.error`, a 502 while the api restarts) with the
  request's URI and headers. `handle /api/*` carries
  `request_body { max_size 1MB }` (2026-10-30): no API body comes near it,
  and the device report's own 256 KiB cap is the api's.
- `backup` — `postgres:18` running `deploy/backup.sh`: gzipped `pg_dump`
  on start and every `BACKUP_INTERVAL_SECONDS` (86400) into the separate
  `backups` volume, kept `BACKUP_KEEP_DAYS` (14, never the newest);
  `make backup`, `make backups`, `make restore file=…`.
- `gluetun` — WireGuard VPN sidecar (`qmcgaw/gluetun:v3`, kill switch by
  default, exposes the WebUI port on the backend network under the alias
  `qbittorrent`). Compose profiles select the torrent client:
  `COMPOSE_PROFILES=vpn` (default via the Makefile) runs `qbittorrent-vpn`
  with `network_mode: service:gluetun`; `novpn` runs a plain `qbittorrent`
  on the backend network. `QBIT_URL=http://qbittorrent:8080` is identical in
  both modes. Dev always uses `novpn`.
- `api` — `uvicorn arc.main:app`, **1 worker** (`--workers 1`): the login rate
  limiter lives in process memory (§7), so N processes would be N times the
  budget. `--no-access-log`, and `--forwarded-allow-ips` pinned to the frontend
  subnet.
- `worker` — `python -m arc.worker`, **exactly 1 instance** (ffmpeg
  concurrency is raised with `MAX_TRANSCODES`, not with a second container:
  the start-up reclaim of §2 treats any lock that is not its own as orphaned,
  so two live workers would requeue each other's work). `stop_grace_period:
  15s`, which must stay above `WORKER_DRAIN_TIMEOUT` (10 s) — the worker uses
  the difference to cancel what the drain could not finish and put those rows
  back to `pending`.
- `db` — postgres:18 with a volume mounted at `/var/lib/postgresql` (18's layout).
- `qbittorrent` — linuxserver/qbittorrent, `/data/downloads` volume shared
  with api/worker, Web UI on internal network only.

Volumes: `arc_data` (`/data`: downloads, renditions, manual, fonts, worker
heartbeat), `pgdata`, `backups`, `qbit_config`, `caddy_data`,
`caddy_config`. `make up` = build → `alembic upgrade head` in a one-off
`api` container → up. Ops runbook: `deploy/README.md`; CLI:
`python -m arc.cli {status,invite,warm-catalogue,import-catalogue,demo-list,recs,prune-unfinished-media,remake-copies,redo-copies,trip-device,device-report}`.
`device-report --device UUID [--last N]` (owner, 2026-10-30; `devices.reports`): prints the device's newest N (default 1) event logs, oldest first, one line per event (`at  kind  episode N  {detail as JSON}`); read-only; a malformed id exits 1, a device with none prints "no report".
`trip-device --trip ID (--device UUID | --clear)` (owner, 2026-10-30; `trips.device.assign_device`, v4 checked by `canonical_device_id`, which the API's `parse_device_id` also uses) sets or clears an **active** trip's `device_id` for any user, logs "trip assigned to a device by the operator", and exits 1 for a malformed id or an unknown or ended trip — the way to give a trip to a device before any client claims it, or to re-home the trips of a device whose storage was reset (it comes back with a new id).
`demo-list` takes `--user-email`, one or more `--add TITLE`, `--status`
(any `ListStatus` value, default `watching`) and `--progress N` (M16's
`--demo` flag goes with FR-D5 in M21): **one status group and one progress per invocation**,
so a plausible list is four or five runs rather than one unreadable command
line. Every title goes through `set_list_entry`, which is what recomputes the
acquisition window and stamps FR-A9's `activated_at` — a seeded entry is
active, unlike an imported one — and the progress rule is the endpoint's own
(non-negative, and raised to the episode count on a `completed` entry); a
progress past the catalogue's episode count is accepted, as the endpoint
accepts it, with a note on stderr. `recs` takes `--user-email` and an optional
`--prompt` and produces one recommendation run through the same
`run_recommendations` as `POST /api/recs/runs`, on the `RECS_PROVIDER` chain —
the one command here that is not idempotent, because a run is an event and
spends one of the ten a user gets per day (FR-R5).

Host (decided 2026-09-08, revised 2026-09-09 when Hetzner's cost-optimised
line went out of stock): Hetzner Cloud CPX22 (2 AMD vCPU, 4 GB, 80 GB NVMe;
Helsinki), Ubuntu 26.04, a 100 GB volume auto-mounted by Hetzner under
`/mnt/HC_Volume_<id>`; `ARC_DATA_DIR` points at a directory on it and
`deploy/docker-compose.host.yml` (added by `make` when the key is set) binds
the `arc_data` volume there. Postgres stays on the NVMe, which Hetzner's
backups snapshot; the volume holds only re-acquirable media. 2 GB swap,
`MAX_TRANSCODES=1`. Hetzner firewall: inbound 22/80/443 + ICMP only. A
primary IPv4, Hetzner backups on. Arc lives in its own Hetzner
project on the owner's account. Domain (decided 2026-09-09): `atomworks.dev`
on Cloudflare Registrar, the owner's umbrella for hobby projects; Arc is
`arc.atomworks.dev` (`PUBLIC_HOST`), an A record with the Cloudflare proxy
off (DNS only) so Caddy terminates TLS and streams directly. Measured: software x264 `veryfast`
transcodes a 24-min 1080p episode in ~4 min on an M-series laptop; expect
5–8 min on the CPX22 at that preset, and 1.5–2× that at the `fast` default
(§5.3a). Hardware encode is not available on Hetzner's shared-vCPU lines; not
needed.

Torrent isolation: qBittorrent runs with `network_mode: service:gluetun`
behind a `gluetun` container holding a WireGuard config from the VPN
provider (kill switch on, so a tunnel drop stops qBittorrent's traffic
instead of leaking to the host IP); `api`/`worker` reach its WebUI through
gluetun's exposed port on the backend network. qBittorrent preferences set
at startup by Arc: stop seeding on completion (ratio limit 0, action **stop**
— never one of the two that delete, because what happens to the data is
retention's decision), upload rate capped low during transfer, plus the queue
policy of §6. Nothing else uses the VPN.

Local dev: `make dev` (see `scripts/dev.sh`) starts `db` and `qbittorrent`
via the dev compose override, then runs `api` and `worker` with hot reload
and `vite dev` for the client with a proxy to the API. Compose is always
invoked with `--env-file .env` because `.env` lives at the repo root.
Production: `make up` (builds images; `ENV=prod`, `DATABASE_URL`, and
`QBIT_URL` are set in the compose file, so `.env` never needs container
hostnames).

## 9. Configuration (env)

App settings (read by `arc/config.py`; secrets are `SecretStr`, never
logged): `ENV` (dev|prod), `LOG_LEVEL`, `PUBLIC_URL`, `DATABASE_URL`,
`SECRET_KEY`, `FERNET_KEY`, `MAL_CLIENT_ID`, `MAL_CLIENT_SECRET`,
`MAL_REDIRECT_URI`, `RECS_PROVIDER` (gemini|openrouter|anthropic, default
gemini), `RECS_MODEL` (comma-separated, tried in order; default
`gemini-3.5-flash,gemini-3.6-flash,gemini-2.5-flash`),
`RECS_FALLBACK_PROVIDER` (blank = no fallback), `RECS_FALLBACK_MODEL`
(comma-separated; defaults to `openai/gpt-5-mini` when the fallback is
openrouter), `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`
(all optional — a model name that does not match its provider, a missing
primary key, and a fallback named without its key are each a startup WARNING),
`GEMINI_BASE_URL`, `OPENROUTER_BASE_URL` (blank = the provider's default),
`LLM_MATCH_SUGGESTIONS` (bool, default false — match suggestions ride the same
provider chain as the recommendations, so it needs no key of its own; on in
production with nothing in the chain configured is a startup ERROR),
`QBIT_URL`, `QBIT_USER`, `QBIT_PASS`, `DATA_DIR`, `MAX_TRANSCODES`,
`MAX_REMUXES` (2; concurrent remuxes per worker process, M20),
`REMUX_AUDIO_BITRATE` (160k; what a remux converts non-AAC audio to),
`REMUX_TIMEOUT_SECONDS` (600; a remux's ffmpeg is killed and retried after it),
`MAX_LIVE_REMUXES` (1; concurrent progressive remuxes per worker process, their
own cap group — M20 T6, §5.3d), `LIVE_IDLE_MINUTES` (10, ≥ 1; no download
progress for this long stops a live remux and requeues it five minutes later),
`LIVE_HEAD_BYTES` (8388608 = 8 MiB, ≥ 1 MiB; contiguous bytes from the file's
start before the live remux probes it). **Production sets
`WORKER_CONCURRENCY=3`** (owner Q13, 2026-10-13; the code default stays 2) so
one live remux, which holds its claim for as long as the download, never
halves the queue.
`BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD`, `MATCH_AUTO_THRESHOLD` (0.85),
`MATCH_MIN_CANDIDATE` (0.40), `MATCH_MIN_TITLE_FOR_AUTO` (0.92; above the
0.88 non-exact cap, so in practice auto-link needs an exact normalised title
or a trusted prior), `LIBRARY_SCAN_INTERVAL_SECONDS` (120),
`LIBRARY_SETTLE_SECONDS` (60), `LIBRARY_SCAN_BATCH` (200),
`LIBRARY_SCAN_COMMIT_EVERY` (25), `VIDEO_EXTENSIONS`, `NYAA_URL`,
`QBIT_CATEGORY` (arc), `QBIT_DOWNLOADS_PATH` (/data/downloads), `FFMPEG_BIN`,
`FFPROBE_BIN`, `FFMPEG_VIDEO_ENCODER` (libx264), `TRANSCODE_PRESET` (fast),
`TRANSCODE_CRF` (19), `TRANSCODE_TUNE` (animation; empty means no `-tune`),
`TRANSCODE_MAXRATE_KBPS` / `TRANSCODE_BUFSIZE_KBPS` (both unset; a maxrate
with no bufsize gets twice the maxrate), `HLS_SEGMENT_SECONDS` (6), `TRANSCODE_TIMEOUT_SECONDS`
(10800), the small offline copy's `OFFLINE_CODEC` (`h264` | `hevc`, default
h264), `OFFLINE_HEIGHT` (720, 144..2160; never upscales), `OFFLINE_CRF` (26),
`OFFLINE_PRESET` (fast) and `OFFLINE_AUDIO_BITRATE` (96k) — FR-P6, M19, §5.3b;
the copies live in the derived `offline_dir` = `DATA_DIR/offline` (resolved),
and the idle rule `offline_idle_days` is an admin setting, not env —
`RETENTION_DRY_RUN` (false), `BACKUP_INTERVAL_SECONDS` (86400) and
`BACKUP_KEEP_DAYS` (14) — read by `deploy/backup.sh`, not by the app —
`QBIT_UPLOAD_LIMIT_KIB` (512), `QBIT_SEEDING`
(false), `QBIT_MAX_ACTIVE_DOWNLOADS` (8), `QBIT_MAX_ACTIVE_TORRENTS` (12),
`STALL_METADATA_MINUTES` (60), `STALL_NO_BYTES_HOURS` (6) — the four of §5.1a's
queue and stall policy; the two stall thresholds count the client's own
`time_active`, and the queue limits only decide what *counts* as active (a
torrent is counted out after 5 min under 2 KiB/s) while the stall rule is the
only thing that removes a dead torrent — `COMPOSE_PROFILES` (vpn|novpn), `VPN_PROVIDER`, `WIREGUARD_PRIVATE_KEY`,
`WIREGUARD_ADDRESSES`, `WIREGUARD_PUBLIC_KEY`, `WIREGUARD_ENDPOINT_IP`,
`WIREGUARD_ENDPOINT_PORT`, `VPN_SERVER_COUNTRIES/CITIES` (deploy-only, read
by gluetun), `WORKER_CONCURRENCY`
(default 2), `WORKER_POLL_INTERVAL` (seconds, default 1), `WORKER_DRAIN_TIMEOUT`
(the shutdown grace: seconds to wait for in-flight jobs on SIGTERM before they
are cancelled and requeued, default 10 — it must stay below the worker
container's `stop_grace_period`, 15 s, or Docker's SIGKILL arrives mid-drain
and the row stays `running`; a test pins the two together),
`WORKER_STALE_AFTER` (seconds before a `running` job with a dead worker is
requeued *by age*, default 7200; transcodes heartbeat their lock, and a worker
*restart* no longer waits for it — the next worker reclaims by identity at
start-up, §2),
`SESSION_TTL_DAYS` (30), `LOGIN_RATE_LIMIT_PER_IP` (10),
`LOGIN_RATE_LIMIT_PER_EMAIL` (5), `LOGIN_RATE_WINDOW_SECONDS` (900),
`INVITE_RATE_LIMIT_PER_IP` (20, the two public invite routes in the same
window),
**M22 account email (spec FR-E1–FR-E4), all optional**: `SMTP_HOST`,
`SMTP_PORT` (587), `SMTP_USER`, `SMTP_PASSWORD` (`SecretStr`), `SMTP_FROM`,
`SMTP_TLS` (`starttls` | `tls` | `none`, default `starttls`; `tls` is
implicit TLS through `SMTP_SSL`), `SMTP_TIMEOUT_SECONDS` (20),
`PASSWORD_RESET_TTL_MINUTES` (60), `RESET_RATE_LIMIT_PER_IP` (5 an hour) and
`RESET_RATE_LIMIT_PER_EMAIL` (3 an hour). `PASSWORD_RESET_TTL_MINUTES` is
bounded 5..1440 and `SMTP_TIMEOUT_SECONDS` 0..300; a blank `SMTP_PORT`,
`SMTP_TLS`, `SMTP_TIMEOUT_SECONDS` or `PASSWORD_RESET_TTL_MINUTES` means the
default, and a blank `SMTP_HOST`, `SMTP_USER` or `SMTP_FROM` means unset.
Email counts as configured when
`SMTP_HOST` and `SMTP_FROM` are set (`services/email/config.py::
email_configured`); unset, every email feature is off and says so. A half-done
configuration — a host without a sender, a user without a password, `none` in
production — is a startup WARNING in `core/config_check.py`
(`email_warnings`; production only, like every check there, and never an
error, so `/api/health`'s count is unaffected). Whether the host
is a relay or Arc's own mail server is open (spec §9) and changes nothing here.
`CORS_ALLOWED_ORIGINS` (comma list, optional; dev origins are added
automatically when `ENV` is not prod), `MAL_API_URL`
(https://api.myanimelist.net/v2) and `MAL_OAUTH_URL`
(https://myanimelist.net/v1/oauth2, the authorize/token host — a separate
setting because MAL puts those on the main site rather than on the API host),
`MAL_IMPORT_INTERVAL_HOURS`
(6), `ANILIST_URL` (https://graphql.anilist.co),
`ANILIST_MIN_INTERVAL_MS` (700, the client's own pacing floor, §6),
`CATALOG_BREAKER_SECONDS` (300, how long a failed catalogue source is skipped
— FR-C6), `OFFLINE_MANAMI_URL` / `OFFLINE_FRIBB_URL` (the two public datasets of
§5.0a; overridable for a mirror or a test), `OFFLINE_CATALOGUE_STALE_DAYS` (14), `TMDB_API_KEY` (unset; a free v3 key from
themoviedb.org/settings/api turns on the enrichment of §5.8 — without it shows
render whatever art AniList and MAL provided, and no attribution line is
shown). `FERNET_KEY` must be set before anyone links MAL and is not rotatable
without re-linking every account. In prod, `arc.main` and `arc.worker` log
an ERROR per production-required key that is missing or still a
placeholder, and `/api/health` reports `config_warnings` (a count).

Deploy-only (compose/Caddy, not read by the app): `PUBLIC_HOST`,
`POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `PUID`, `PGID`, `TZ`.
`.env` holds host-side values (`localhost` URLs) used by `make dev`, tests,
and processes run directly; inside Compose the `api`/`worker` services
override `DATABASE_URL` and `QBIT_URL` with the service hostnames
(`db`, `qbittorrent`) structurally, alongside `ENV=prod`.

Rule values (N, G, D, groups, resolution,
languages) live in the `settings` table and are editable by admin, seeded by
the initial migration. **Every key in `DEFAULT_SETTINGS` is admin-editable at
runtime** through `GET`/`PUT /api/settings` — nothing in that table needs a
redeploy, a shell or a database console to change, which is M14's definition
of done. `MAX_TRANSCODES` is host capacity and lives only in env (it is not in
the settings table).

Configuration problems are checked at startup by both the api and the worker
(`arc/core/config_check.py`) and logged at two levels. **ERROR** means the
deployment is broken -- a missing `SECRET_KEY`, a localhost `PUBLIC_URL` -- and
is what `GET /api/health` counts as `config_warnings`; a healthy deploy reports
0 — `LLM_MATCH_SUGGESTIONS` on with no provider in the chain is one of these,
because the flag is an operator saying the feature should be on. **WARNING**
means an optional feature is off and does *not* count: today, the
recommendations key being unset, a `RECS_MODEL` that does not look like
the selected `RECS_PROVIDER`'s, and `TMDB_API_KEY` being unset (§5.8: key art
and stills are simply not enriched, which is invisible without the line). "Is anything configured" is
`config_check.model_chain_configured`, a deliberate restatement of
`recs.factory.chain_entries` (the factory imports `is_placeholder` from
config_check, so importing it back would be a cycle) with a test pinning the
two together.

## 10. Testing strategy

- Parser/matcher: corpus of ≥ 200 real release names with expected
  (title_key, episode, season, kind, group, version); assert confidence tiers.
  `tests/fixtures/release_names.txt` stands at 269 names, 100 % on episode+kind
  and title_key, with a floor in `test_parser_corpus.py` so the cases added for
  a bug cannot be deleted along with the fix.
- **Query corpus** (`tests/fixtures/query_corpus.txt`, 2026-09-14): the other
  half of a match, and the half no parser corpus can pin. One block per real
  case — the catalogue entry (titles, synonyms, format, episode count, year,
  whether it has a prequel), the episode being searched for, the query forms
  `queries()` must build, the forms it must **not** build, real nyaa.si release
  names `acceptable()` must accept and reject, and which of the accepted ones
  `rank()` must prefer. A block may also carry `batch_accept` / `batch_reject`
  (2026-09-18), the batch half of the same two fields: names that
  `acceptable(…, batches=True)` must take as a candidate — each of them
  asserted to be rejected by the *default* call as well, since `batches`
  defaulting to false is the whole of FR-A4's guarantee — and names it must
  refuse even then, the wrong season and a range that does not reach the
  episode among them. A separate test walks every `reject` line in the file
  that really is a batch and asserts it is still rejected, and rejected *as a
  batch*, with the argument defaulted off. A block may also declare
  `prequel_episodes`, which the
  reader feeds through the real `absolute_offset()` walk (2026-09-17) so the
  absolute forms and the absolute acceptance rule are asserted from the block's
  own counts rather than from a catalogue fact the file cannot show.
  Twenty cases, every one of them a show that sat in
  `searching` on production (or a film that quietly stood in for one): Rakudai
  (the head form), Mushoku Tensei S3 (the
  short forms), Frieren S1 and S2, One-Room TA (`SxxEyy` and its two batches),
  the *Dagashi Kashi* season pack, Made in Abyss S2 (the head form that must
  not be asked), Cowboy Bebop's year pair, Yarichin☆Bitch-bu and Love Live!
  Superstar!! (symbols), Fate/Zero (the slash), two dub-versus-sub pairs, three
  films and the *Kizumonogatari* trilogy, whose three parts share one name and
  carry no episode number — the case the strict single title rule exists for —
  *Jujutsu Kaisen* season two, whose releases are numbered 25–47 where the
  catalogue numbers them 1–23, and two *Kimetsu no Yaiba* blocks for the batch
  fallback — the pack that holds episode 10, the unnamed pack, the wrong
  season's pack, and the 01–12 pack that is not episode 20's. The
  **group-narrowed forms** of 2026-09-18 (§6) are
  pure in the same way and could join it, but what a block cannot express is
  *when* they are asked — that is a property of the search and the running
  pool, not of one entry — so `group_queries` and the narrowing are pinned by
  explicit tests in `test_nyaa.py`: the form × group list and its order, the
  preferred groups coming first and de-duplicated, the production case found
  off `Kimetsu no Yaiba - 10 HorribleSubs`, the three-candidate stop, an airing
  show that asks none, and the request ceiling — plus two in
  `test_acquisition_jobs.py` for the job end to end. It runs **offline** — `queries`, `acceptable` and `rank` are
  pure functions of an `anime` row — so a query form is a claim about what
  release groups write, dated and written down where it can be argued with.
- Acquisition window: property tests over progress/N/aired combos.
- MAL rules: table-driven tests proving no write occurs without a
  user-originated event, progress never lowered automatically, revert
  round-trips.
- Retention: time-travel tests with frozen clock.
- API: httpx AsyncClient against a temp Postgres (testcontainers) or SQLite
  fallback for fast runs.
- Media: ffmpeg invoked on a 5-second fixture in a dedicated test marked
  `slow`; mocked elsewhere.
- **M20 (on-demand playback) in four layers.** (1) **Pure tables**, no
  database and no ffmpeg: the copyability verdict and the remux arguments
  over recorded ffprobe fixtures (`tests/media/test_remux_plan.py`), ASS/SRT →
  WebVTT and the segment/playlist cutters (`tests/media/test_subtitles.py`),
  the download front, the gated reader and the live playlist re-emission
  (`tests/media/test_live_pure.py`), and the window, prefetch, device-skip and
  grace rules as functions of their inputs. (2) **Handler tests against
  Postgres with a fake ffmpeg** (`tests/media_helpers.py`,
  `tests/live_helpers.py`: executable stand-ins first on `PATH` that record
  their argv and write plausible output) and the qBittorrent stub's `pieceStates`/
  `properties`: `test_remux_jobs.py`, `test_remux_races.py`,
  `test_live_jobs.py`, `test_live_stream.py`, `test_live_review.py`,
  `test_window_m20*.py`, `test_demand_api.py`, `test_retention_m20.py`,
  `test_remembered_release.py`. (3) **Real-ffmpeg `slow` tests** on a
  library episode cloned with `cp -c` into the test's own `DATA_DIR`
  (skipped when there is none): `test_remux_slow.py` (a whole remux) and
  `test_live_slow.py` (a growing MKV through the front gate, deterministic
  restarts, subtitles flushed mid-run). (4) **The end-to-end flow**,
  `tests/slow/test_m20_flow.py` (`slow` + `pg`, about 10 s): qBittorrent and
  Nyaa stubbed, ffmpeg and the matcher real, the worker's own `run_job` per
  step — window (N = 1) → demand → sequential add → a live EVENT playlist
  with cues fetched through the API → adoption with no second ffmpeg →
  completion (the first MAL write and job, and none before) → deletion at
  `watched_grace_hours = 0` with the torrent row kept as `evicted` → a
  re-demand re-adding the same hash with no Nyaa request. Real Safari/iPad
  playback stays a manual check.
- **M22 end to end**, `tests/slow/test_m22_flow.py` (`slow` + `pg`, about
  13 s for the three): Nyaa and qBittorrent stubbed at their HTTP boundary
  as in the M20/M21 flows (never a real torrent), ffmpeg real on samples made
  at test time with `lavfi` (H.264 + AAC, no subtitles, so an ffmpeg without
  libass runs it; no library file needed). (1) Keep one unlisted episode →
  search → download → real matcher → remux → `GET …/keep` ready → the small
  copy → a device report → `compute_wants` shelves it `kept_on_device`; one
  episode searched and fetched, no list entry, nothing for MyAnimeList, and
  `POST …/offline` on a not-ready episode 404 with nothing written. (2) A
  real libx264 encode under the real `run_worker_loop`, stopped through
  `POST /api/jobs/{id}/stop` once the ffmpeg child is seen in `ps`: its
  process group gone, the job `cancelled`, the episode `failed`, no staging
  directory, no `IllegalStateChangeError` logged; `…/retry` reaches `ready`.
  (3) Forgot password through the app's own `smtplib` to a fake SMTP server
  on `asyncio.start_server` (`SMTP_TLS=none`): the mailed link resets, the
  old session is refused, the new password signs in, an unknown address gets
  the same answer and no connection, and no log record carries the token.
  Skipped without ffmpeg; CI deselects `slow`.
- Recommendations: every backend is behind a `RecsModel` protocol and is a
  fake everywhere except `server/tests/recs_eval`, whose `live` test calls
  whichever provider `RECS_PROVIDER` names (and skips when that provider has
  no key). `live` is excluded by pytest `addopts` so `make test` never
  spends money; run it with `uv run pytest -m live` and an exported key. The
  eval itself is five frozen runs (list + pool + recorded answer) asserting
  what FR-R3/FR-R4 imply: 3–5 picks, all from the pool, none already watched,
  every case naming a show from the user's history.
- Offline catalogue (M15.5): parsing is tested against a **real slice** of both
  files — `tests/fixtures/offline/{manami-slice.jsonl,fribb-slice.json}`, 29
  records captured from release `2026-27` by `scripts/capture_offline.py`,
  chosen for coverage (the five Mushoku Tensei entries a matcher has to tell
  apart, Frieren, three films, an entry with no season year, one with no
  MyAnimeList source at all, a film whose TMDB id is a list, and an entry with
  no TMDB id). A fixture invented from the documentation would agree with the
  documentation; these files' interesting shapes are all things somebody else
  chose. The import, the job and the CLI run against a real Postgres with the
  download behind an `httpx.MockTransport`; nothing in the suite fetches
  either dataset.

### Continuous integration (M16)

`.github/workflows/ci.yml` runs on pushes to `main` and on every pull request,
as three jobs in parallel, each with its own dependency cache:

| Job | What it runs |
|---|---|
| `server` | `postgres:18` as a service container (the CI equivalent of `make dev-db`), uv with Python 3.14, `uv sync --all-groups`, then `uv run pytest -q -m "not slow and not live" --cov=arc --cov-report=xml --cov-report=term-missing:skip-covered` against `TEST_DATABASE_URL=postgresql+asyncpg://arc:arc@localhost:5432/arc`. |
| `client` | pnpm (pinned in the workflow's `env`, since `client/package.json` carries no `packageManager` field) + Node 24, `pnpm install --frozen-lockfile`, `pnpm exec vitest run --coverage`. |
| `lint` | The six commands of `make lint`, one step per tool so a failure names the tool without opening the log. |

Three things about it are load-bearing rather than incidental:

- **No secrets, and no network to a real service.** AniList, MAL, TMDB, Nyaa,
  qBittorrent and the recommendation providers are all behind mock transports
  or fakes in the suite; the only tests that reach a real dependency are
  marked, and both marks are deselected. `slow` is deselected so the runner
  needs no ffmpeg — every other test that touches ffmpeg or ffprobe writes a
  fake executable onto `PATH` (`tests/media_helpers.py`, `tests/test_probe.py`)
  — and `live` because it spends provider quota. This is the one place CI and
  `make test` differ: locally, where ffmpeg is installed, `make test` runs the
  `slow` file too.
- **`not live` is repeated on the command line.** A `-m` argument *replaces*
  the expression in `addopts`, so `-m "not slow"` alone would quietly re-select
  the live eval that `addopts` exists to exclude.
- **The coverage summary is ten lines of `python3`.** Each suite job parses its
  own report — Cobertura's `line-rate` from `coverage.xml`, the `LF:`/`LH:`
  totals from `lcov.info` — and appends a small table to
  `$GITHUB_STEP_SUMMARY`. No third-party action, and therefore no token and no
  upload of the code's shape to a third party. The reports themselves are
  uploaded as build artifacts (`server-coverage`, `client-coverage`).

Coverage is opt-in on both sides: `[tool.coverage]` in `server/pyproject.toml`
and `test.coverage` in `client/vite.config.ts` only say what to measure *when
asked*, so `make test` is exactly as fast as it was.

## 11. Decision log

- 2026-09-05 — Chose Python/FastAPI over Node/Go for parsing and media
  tooling; React/Vite client for player ecosystem.
- 2026-09-05 — Postgres-backed job table instead of Redis/Celery to keep the
  deploy to one box with fewer services.
- 2026-09-05 — Full transcode with burned-in subs for every file (owner's
  preference), HLS fMP4 output.
- 2026-09-05 — qBittorrent sidecar over embedded libtorrent.
- 2026-09-05 — Claude `claude-opus-5` with structured outputs for recs and
  match suggestions; server-side fallbacks enabled.
- 2026-09-05 — Hosting provider deferred; design constrained to a single
  Docker Compose host.
- 2026-09-05 — M0 landed. `.env.example` lives at the repo root (compose
  invoked with `--env-file .env`); `scripts/dev.sh` + Makefile added;
  Tailwind v4 is config-less; stdlib logging (JSON in prod) instead of
  structlog; `uv` manages Python, `pnpm` the client; secrets are
  `SecretStr`; compose sets `ENV=prod` structurally.
- 2026-09-05 — Stack moved to latest: Python 3.14, Postgres 18, React 19.
  TypeScript 7 was tried and reverted to 6.x: typescript-eslint refuses TS 7,
  which left the client unlinted; the user chose full lint coverage
  (incl. type-aware rules like no-floating-promises) over the newer
  compiler. Revisit when typescript-eslint supports 7.
- 2026-09-05 — M1 schema decisions: BIGINT identity PKs (anime uses the
  AniList id; composite PKs for list_entries/watch_progress/wants); enums are
  `StrEnum` stored as VARCHAR(32), not native PG enums; JSONB for JSON;
  `jobs` gained `max_attempts` and `started_at`; `watch_progress.completed_at`
  added for retention; unique on lower(email), media_files.path,
  torrents.info_hash; `mal_write_log.anime_id` is RESTRICT; `max_transcodes`
  removed from the settings seed. Extra indexes: anime.mal_id,
  rec_runs(user_id, created_at). Postgres-backed tests run against the dev
  compose db (`arc_test`), gated by the `pg` marker.
- 2026-09-05 — M1 job queue: Postgres `SKIP LOCKED` claim, attempts counted
  at claim time, dedupe via `payload.dedupe_key` (no column), backoff
  10/60/300 s then ×5 capped at 1 h, `WORKER_*` settings, `/api/jobs`
  endpoints (auth deferred to M2), success status named `done`.
- 2026-09-05 — Dropped `DEV_DATABASE_URL`/`DEV_QBIT_URL`: `.env` now holds
  localhost URLs and Compose sets container hostnames in `environment:`.
  Running the API or worker directly from `server/` needs no exports.
- 2026-09-05 — M2 auth: `invites.created_at` added (migration 2); email
  mismatch on accept is 409; bootstrap admin from env at API startup, never
  overwrites; session purge is an hourly scheduler task in the worker, not a
  job row; `/api/jobs` is admin-only.
- 2026-09-05 — M2 security review fixes: forwarded-IP trust limited to the
  compose subnet; one uvicorn worker until the rate limiter is shared;
  bootstrap tolerates the multi-worker race; CORS outermost; sliding session
  cookie re-issued; rate-limiter memory bounded; Argon2 off the loop;
  `PUBLIC_URL` derived from `PUBLIC_HOST` in compose; zero-admin guard;
  invite routes rate-limited; docs hidden in prod; `.env.example` ships no
  admin password; `ix_sessions_expires_at` (migration 3).
- 2026-09-06 — M3 catalogue: `anime.description` column (migration 4);
  `AnimeDetail.episodes` is the episode list and `episode_count` the AniList
  count; preferred title = english else romaji; relations filtered to anime;
  episode rows created from the airing schedule (never deleted, state never
  downgraded); refresh jobs: daily 04:00 UTC sweep of followed/releasing
  shows plus hourly pre-air sweep (−6 h … +90 min). AniList was disabled
  upstream (403) during M3, so fixtures are hand-built from public data and
  `scripts/capture_anilist.py` must be re-run when it returns.
- 2026-09-06 — M3 review fixes: aired schedule paged past 100 episodes;
  `aired` also inferred from the highest aired number for NULL air dates;
  search upsert is one multi-row statement; refresh sweeps space children
  5 s apart starting after the last queued refresh; job names live in a
  handler-free `anilist/names.py`; `scripts/` is linted.
- 2026-09-06 — M3b: internal anime ids with AniList/MAL external ids; MAL
  official API as read-only fallback behind a `CatalogSource` interface and
  a circuit breaker; estimated air dates from broadcast slots; migrations
  squashed into a single initial revision since nothing has shipped.
- 2026-09-06 — M4: schedule and home endpoints read the cache only; behind
  counts only `watching` shows; new-this-week covers watching+planned; the
  season sweep carries `nextAiringEpisode`; stale next-airing ignored after
  7 days.
- 2026-09-06 — M4 review fixes: estimated next-airing never overwrites
  AniList data; `next_at_estimated` on schedule entries; sweep schedules
  detail refreshes for unplaced season rows; `PATCH /api/users/me` lets a
  user change their timezone (spec §2 users now have an editable timezone).
- 2026-09-06 — M5: parser corpus + matcher acceptance fixtures are the
  specification; prior is a bounded bonus; non-exact cap 0.88; review API
  open to any signed-in user (admin-only scoping deferred to M14);
  `ffprobe` optional locally (now installed via brew).
- 2026-09-06 — M5 review fixes: two-bar auto-link rule (confidence AND
  close title / trusted prior); prior needs title ≥ 0.60; movies match as
  episode 1 of a MOVIE entry; recap `.5` files always review; an existing
  link is never cleared automatically; scans batch and commit incrementally.
- 2026-09-06 — M6 acquisition: on_hold generates no wants; `p` is the max of
  completed and list progress; season assumed 1 when unmarked on either
  side; unavailable episodes retry after 1 day; per-show overrides in the
  settings table (no schema change); qBittorrent 5 add dialect handled;
  live DoD run downloaded one episode end to end.
- 2026-09-06 — M7 transcode: progress/failure in the job payload (no
  schema change); subtitle + fonts extracted to temp files before the
  single encode pass; `ready → preparing` edge for force re-encode;
  ffmpeg-full for local dev (libass); live encode of a real 1080p episode
  verified by eye (subtitle burned in).
- 2026-09-06 — M7 review fixes: advisory lock + temp-dir rename around the
  encode; heartbeat while queued for a slot; failure reason keeps its head;
  partial output cleaned on failure; home route carries episode progress
  fields; `rendition.notes`; expression index migration for transcode-job
  lookups.
- 2026-09-06 — Nyaa search runs every query form and merges by hash; the
  first live pick (Erai-raws) was correct over a partial pool that missed
  the more-seeded SubsPlease release because the search stopped at the
  first form that returned anything.
- 2026-09-07 — M8 streaming/player: session-gated HLS with native Range,
  ETag/304 and immutable segment caching; 90 % completion raises list
  progress only (status untouched) and creates a Watching entry when
  missing; un-mark never rolls back; player outside the app shell; hls.js
  lazy chunk; beacon reporting.
- 2026-09-07 — M9 MAL sync: stateless encrypted OAuth state; `conflict`
  cause and `skipped` status added to the write log (never writes);
  watch-cause pushes never lower progress or clear a score; import never
  deletes local data; revert = newest ok row per field.
- 2026-09-07 — M9 review fix: per-field causes live in pending log rows
  written at event time, not in the job payload (dedupe was dropping the
  cause and could let a watch event lower MAL progress); push consumes the
  rows.
- 2026-09-08 — Live MAL link verified end to end on the real account (784
  entries imported in chunks; create, watch advance, revert and delete all
  landed on MAL and were undone). The first import immediately wanted ~30
  episodes of the imported Watching/Planned shows and saturated the worker
  with searches while a MAL push waited; added the acquisition pause switch
  (migration 4 seeds the key) and job priorities. Acquisition is paused in
  dev until the owner resumes it.
- 2026-09-08 — M10 retention: grace anchored on completions from
  watch_progress plus dropped wants (want rows vanish when a user watches
  past them); the D window also runs from the last list edit so a revived
  want is not re-dropped by the same run; stale drops are sticky until the
  user acts; manual-drop root deletable; drop_reason stored as the spec's
  literal text.
- 2026-09-08 — M10 review fixes: wants that end because the show left
  watching/planned are dropped, not deleted; MAL imports keep `updated_at`
  for undated unchanged rows; stale-drop revival needs an Arc-side action;
  qBittorrent outage skips per episode; no-files episodes reset.
- 2026-09-09 — Host revised to CPX22 + 100 GB volume (CX line out of stock);
  `ARC_DATA_DIR` + `deploy/docker-compose.host.yml` bind media to the volume.
- 2026-09-09 — Domain: `atomworks.dev` (Cloudflare), Arc at
  `arc.atomworks.dev`, DNS only (no proxy); MAL callback moves to that host.
- 2026-09-08 — Hosting: Hetzner CX33 + 250 GB volume, own project; gluetun
  VPN for qBittorrent only; seeding disabled at startup via preferences.
- 2026-09-08 — M11 readiness: healthchecks incl. worker heartbeat file,
  backup service + restore targets, client baked into the Caddy image,
  security headers (HSTS bug over http caught and fixed), startup config
  check, CLI (`status`, `invite`, `warm-catalogue`, `demo-list`),
  `deploy/README.md` runbook.
- 2026-09-08 — gluetun sidecar behind compose profiles (`vpn` default,
  `novpn`); seeding disabled via qBittorrent preferences + a stop-on-seed
  poll; dev's 697 torrent now stopped rather than seeding.
- 2026-09-10 — M12 server: `arc/services/recs/` (pool, history, prompt,
  schema, claude, runs) and `GET`/`POST /api/recs`. Picks are identified by
  Arc's internal `anime_id` rather than §5.6's original `anilist_id` — the
  catalogue moved to internal ids in M3b and a cached row may have no AniList
  id. The pool gives each source a share of the forty (20/12/rest) because a
  season alone is larger than the pool; `anime` has no popularity column, so
  seasonal order is insertion (`id`) order, which is the order the
  `POPULARITY_DESC` sweep wrote. 3–5 picks and the pool-membership rule are
  enforced in code, not in the schema (structured outputs support neither
  `minItems` nor string lengths). `RECS_MODEL` added (default
  `claude-opus-5`); a missing `ANTHROPIC_API_KEY` in prod is a WARNING rather
  than an ERROR and does not count towards `/api/health`'s
  `config_warnings`, so a phase 1 deploy still reports zero. Rate limit reads
  `rec_runs` directly — no migration. Prompt eval in `server/tests/recs_eval`
  with five recorded runs; the live test is marked `live` and excluded from
  `make test` by `addopts`.
- 2026-09-10 — Recommendations ship on Gemini free tier via its
  OpenAI-compatible endpoint; Anthropic and OpenRouter selectable by
  RECS_PROVIDER. One `RecsModel` protocol, two implementations
  (`claude.py`, `openai_compat.py`) and a `build_recs_model` factory that
  returns `None` — never raises — when the selected provider has no key.
  `LLM_API_KEY`/`LLM_BASE_URL` added; `RECS_MODEL` default becomes
  `gemini-3.8-flash` and is not interchangeable between providers. Three
  things were established against the live endpoint and contradict how the
  options are usually written up: Gemini takes its `thinking_config` under
  a body field itself named `extra_body` (`{google: …}` at the top level is
  a 400); its reasoning tokens are drawn from `max_tokens`, so 6000 returned
  half-written JSON and the budget is now 16000; and a truncated answer can
  arrive without `finish_reason: length`, so unparseable JSON on a stream
  that never said `stop` is treated as truncation. The refusal 503 detail is
  now provider-neutral ("The model declined this request").
  **Open for the owner:** the Gemini free tier allows 20 requests per day
  per model for the whole deployment, while FR-R5's limit is 10 runs per
  *user* per day — so a third active user can exhaust the provider before
  Arc's own limit binds, and they see a 502. Options: lower FR-R5's limit,
  add a deployment-wide daily cap, or pay for a Gemini tier.
- 2026-09-10 -- M12 review pass. `arc/services/recs/base.py` now holds the
  `RecsModel` protocol, the exception hierarchy, `parse_picks` and the retry,
  so neither backend imports the other. Both budgets raised to 16000 tokens
  with reasoning turned down, because on **both** providers the reasoning is
  drawn from the same budget as the answer and a small one deletes it rather
  than shortening it. Per-attempt timeout 20 s, SDK retries off, one retry of
  our own after 1 s -- retrying unavailability and truncated/empty streams,
  never a refusal or a schema mismatch. Gemini's `thinking_config` passthrough
  replaced by the portable top-level `reasoning_effort: low`:
  `gemini-2.5-flash` rejects the Google form outright (400 "Thinking level is
  not supported for this model"), and an OpenAI-compatible provider that does
  not understand the portable one ignores it. Default `RECS_MODEL` is now
  `gemini-3.5-flash` on measurement -- 3.7 and 3.8 were both under "high
  demand" (early-terminated streams, a 503, one 47 s answer) while 3.5 answered
  a full forty-candidate prompt in about four seconds. The run commits after
  building the pool and before calling the model, so no Postgres row locks are
  held across a third-party call; a fetched relation therefore survives a
  failed run, which is correct (it is cache). The mood prompt is fenced and the
  system prompt states it is data. Pool sources bounded (season `LIMIT 4x cap`,
  50 relation seeds, 10 fetches or a 5 s deadline). `config_check` gained a
  `RECS_MODEL`/`RECS_PROVIDER` mismatch warning, and the factory treats a
  placeholder key as no key.
- 2026-09-10 — Recommendation model chain: Gemini free-tier models in rotation
  with a daily-quota cooldown, OpenRouter as the paid fallback (owner
  decision). `RECS_MODEL` and `RECS_FALLBACK_MODEL` are comma-separated lists
  tried in order; keys are per provider (`GEMINI_API_KEY`,
  `OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`) because the chain holds two
  providers at once, which `LLM_API_KEY` could not express. Only
  `RecsUnavailable` advances the chain — a refusal or an unusable answer stops
  it, since neither is about availability. A 429 is classified from its body:
  a per-day quota id (or the free tier's `limit: 20`) means the model is spent
  and it is skipped until the next 08:00 UTC; anything else is transient and
  merely moves on. Cooldowns are in memory on the chain object, so a restart
  costs one wasted request. `GET /api/recs` exposes the chain's state to admins
  only.
- 2026-09-10 — Continuations shown as a deterministic secondary section; main
  pool ranks by AniList popularity/score and excludes recaps, specials and
  franchise continuations (owner decision). `anime` gained `popularity` and
  `average_score` (migration `95d81ee797af`, nullable and unindexed, filled
  from AniList's `popularity`/`averageScore` and MAL's
  `num_list_users`/`mean`×10); existing rows fill in on their next refresh
  rather than by a backfill, since `NULLS LAST` sorts an unranked row where it
  belongs anyway. Continuations reuse the pool's bounded relation resolution
  and are stored in `rec_runs.picks` beside the picks with a `kind` tag, so
  neither the column nor the API's existing pick shape changed.
- 2026-09-10 — M13: match suggestions ride the M12 provider chain; shown in the
  review queue, never applied. `base.py` grew a general layer — `JsonModel`
  with `complete(system, user, schema, name) -> JsonResult` — and
  `RecsModel.recommend` became a one-line adapter over it, so the rotation,
  the daily-quota cooldowns, the retry and the refusal handling are shared
  rather than reimplemented; `build_recs_model` is now an alias of
  `build_model`, and the chain is one per process on both sides — the API's on
  `app.state`, the worker's a module-level `shared_model` closed at shutdown —
  so the daily-quota cooldowns outlive a single job. `LLM_MATCH_SUGGESTIONS`
  now means
  "the M12 chain is configured" rather than "there is an Anthropic key", and
  the config check names the flag rather than `ANTHROPIC_API_KEY`.
- 2026-09-10 — M14: settings API (validated), job retry/cancel + summary,
  qBittorrent status, disk usage; overrides editor deferred to M16 (it landed
  there on 2026-09-18 — see the log entry of that date).
- 2026-09-11 — M15 sign-off (owner): Schedule joins the toolbar nav (and the
  top of the phone "More" sheet; the four tabs are unchanged). Watch Now's
  hero becomes a cycling set of season recommendations built client-side —
  **at most two** slides for the latest run's picks whose show airs this
  season or next (banner-first among them), then the rest of the six from
  unfollowed shows of the cached season, *ranked* by overlap with the viewer's
  top-3 genres (weighted by list score, dropped entries excluded) rather than
  filtered by it, then by `popularity` (nulls last), then by having a banner,
  then by the grid's own order — hidden only when there is genuinely nothing.
  Revised the same day after the owner saw a hero of nothing but last night's
  picks: season rows cached through the MAL fallback carry no genres until a
  detail fetch reaches them, so a ≥ 2-genre *filter* excluded the whole season
  while the "list has no genres" escape hatch stayed shut. The hero ranks on
  the `popularity` that `AnimeSummary` gained the same day (see the entry
  below) rather than on the order the grid was built in — the same key the
  recommendation pool has always used; the client ranks by `popularity` and
  `average_score` and renders neither. It otherwise reads four caches that
  already exist
  (`/api/home`, `/api/schedule`, `/api/recs`, `/api/list`). Continue watching
  becomes its own shelf and "Up Next" narrows to ready-but-unstarted episodes,
  renamed "Ready to watch".
- 2026-09-12 — **Superseded the same day** by the fixed-frame entry at the end
  of this log. M15 hero framing (owner: "too zoomed in"): a banner hero sized
  its *frame* to the banner instead of cropping every banner to 21:9. AniList
  banners are ~1900 × 400 (≈4.75:1) and `object-fit: cover` in a 2.33:1 frame
  showed only the middle half of one. `HeroFrame` reads the image's intrinsic
  size on load and sets `aspect-ratio` inline, clamped to [21/9, 3.6], with a
  200 ms transition; 21:9 stays the class-level default until the image loads,
  and a 16:9 backdrop from any later source still lands on 21:9. Poster heroes
  stay 21:9 — the wash fills the frame, it does not shape it. `Artwork` gained
  `aspect` (measured ratio, inline) and `onNaturalSize` (intrinsic size on
  load, reported from both the ref and `onLoad` so a cached image still
  counts).
- 2026-09-11 — M15 hero art (owner: "hero art is extremely low quality"): a
  hero never scales a poster up to fill its 21:9 frame. `components/ui/
  HeroFrame` picks between two frames — AniList's ~1900 px `banner_url`
  cropped to the frame, or, when there is none (the ordinary MAL case), a
  *poster hero*: the cover blurred (40 px, scale 1.15, brightness 0.5,
  saturate 1.2) as a colour wash behind the scrim, with the crisp 2:3 poster
  laid beside the title (sized from the frame's height, ≈180 px on a laptop).
  Both Watch Now's carousel and the show page use it, and hero images are
  `loading="eager" decoding="async"` (`Artwork` gained an `eager` prop).
  Watch Now's hero set now also prefers shows that *have* a banner: candidates
  are partitioned banner-first, and banner-less ones are only admitted when
  fewer than three banners qualified. `anime.ts` gains `bannerArt`/`hasBanner`;
  `heroArt` (banner → key visual) stays, for episode stills with none of their
  own. The toolbar mark is now a `<Link to="/">` labelled "Arc — Watch Now"
  with a decorative `<img>` (owner).
- 2026-09-11 — M15.5 approved (owner): offline catalogue import (manami DB +
  Fribb id map) as the first stop for search/matching/ids; TMDB enrichment for
  art, stills and credits behind AniList. Kitsu not adopted.
- 2026-09-12 — M15.5 bullets 2 and 3 as built: the offline catalogue answers
  search (behind the cached rows, ahead of the live page), is the *first*
  candidate source for filename matching (the live search runs only when it
  finds nothing), fills the missing AniList/MAL id in every cache upsert and in
  `catalog_reconcile`, and seeds a season when both live sources fail. Its rows
  are materialised into `anime` as the **weakest** source
  (`SOURCE_STRENGTH = anilist, mal, offline`): nulls only, no `refreshed_at`,
  no `detail_source`, so opening one still fetches and the first live payload
  overwrites everything it wrote. The season fallback lives in
  `catalog_season_sweep` rather than in `CatalogService`, which composes two
  HTTP sources, holds no session, and has exactly one caller of `season()`.
  Offline gets its own strength tuple rather than joining `SOURCE_NAMES` so
  that `GET /api/catalog/status` keeps reporting the two live sources only.
- 2026-09-11 — M15 shell: the left sidebar becomes a top toolbar with an avatar
  menu, and phones get a bottom tab bar with a "More" sheet (owner decisions,
  2026-09-11). The palette in `client/src/index.css` is replaced wholesale by
  the design handoff's tokens; `--arc-accent`/`--arc-accent-contrast` stay as
  aliases of ember until every page is restyled, and `--arc-ok/warn/error` are
  re-tuned for the new ground (all ≥ 4.5:1). Shared primitives land in
  `client/src/components/ui/`; `CoverThumb` becomes a thin wrapper over
  `Artwork` so untouched pages keep rendering. `Search.tsx` now follows `?q=`
  rather than only seeding from it, because the toolbar owns the search field.
- 2026-09-11 — M15 data: key art (extraLarge cover), staff credits and episode
  stills/titles from AniList for the redesigned Show and Home; MAL fallback
  carries studio only. Three nullable columns (`anime.cover_large_url`,
  `anime.credits`, `episodes.still_url`), one revision, no backfill: every row
  fills in on its next catalogue refresh. `staff` and `streamingEpisodes` go in
  `DETAIL_SELECTION` and not in the summary fragment, so search and the season
  sweep stay as cheap as they were; `coverImage.extraLarge` was already in the
  fragment, so `cover_large_url` is a summary column and a card gets it free.
  Episode titles and stills are written **only where null**
  (`coalesce(episodes.<col>, excluded.<col>)`), so a title confirmed in the
  match queue outranks every later refresh, and an entry whose
  "Episode N - Title" does not parse is ignored rather than placed by guess —
  the one exception being a list exactly as long as the show, where AniList's
  order is the episode order.
- 2026-09-11 — Cache rule 3 generalised: the *fallback* source may fill nulls
  but never overwrite a non-null value the *primary* wrote, and that now covers
  the **summary** columns as well as the detail ones, judged against
  `summary_source` and `detail_source` respectively. Strength is read off
  `SOURCE_NAMES` (the order `CatalogService` tries them), so equal ranks are
  not outranked — a source always corrects its own earlier answer — and a third
  source would need no new branch. A fill-only pass leaves the source column
  alone, so it does not quietly become the author of columns it did not write.
  Found because a MAL-fallback refresh was replacing AniList's 1900 px cover
  with MAL's 230 px one, which the M15 redesign renders at card and hero size.
  The racing `INSERT … ON CONFLICT` in `_insert_new` stopped writing summary
  columns from `excluded` at the same time — it now assigns the arbiter column
  to itself, a no-op that still returns the row — so `_apply` is the only place
  precedence is expressed.
- 2026-09-11 — `AnimeSummary` gains `genres[]`, `banner_url` and `studio`
  (existing columns, no migration) for Home's hero, Browse's chips and My
  List's rows. They are *detail* columns served on a summary, read off the
  cached row: empty/null on a show only a search has touched, filled on its
  next detail fetch. Adding them to the AniList summary fragment was rejected —
  twenty extra field sets per keystroke and two hundred per season sweep for a
  chip — and adding them to the summary *write* path would blank them on every
  search that passed over a detailed row.
- 2026-09-11 — `AnimeDetail.relations[]` gained `cover_url`, `cover_large_url`,
  `episodes` and `season_year` for the Show page's "The franchise, in order"
  rail, read from the cached `anime` row in the same single query that already
  resolved the internal id (now selecting named columns into a `RelatedAnime`
  record rather than loading whole rows). Null on a relation Arc has no row
  for, and deliberately so: fetching a dozen relations per show page would be a
  dozen upstream requests against a 30/min budget to fill a rail nobody may
  scroll to. They fill in when somebody opens the related show or a sweep
  reaches it. The internal id stays `id` — the field that has always carried
  it — rather than gaining a second name.
- 2026-09-11 — `GET /api/anime/search` merges local catalogue hits in front of
  the live results (`catalog/local.py`): every word of the query must appear as
  a case-insensitive substring of `title_romaji`, `title_english` or the
  synonyms, ordered exact/prefix title → followed → popularity, capped at 20,
  page 1 only, de-duplicated with the live page by internal id. An upstream
  failure with local hits is now a 200 rather than a 502. The owner searched
  "jobless reincarnation" during the AniList outage and got nothing back for a
  show that was cached, on their list and downloading, because the MAL fallback
  matches whole words from the start of a title.
- 2026-09-11 — Transcode defaults raised to preset fast / CRF 19 / tune
  animation after the owner judged veryfast/CRF 20 too soft; configurable
  (`TRANSCODE_PRESET`, `TRANSCODE_CRF`, `TRANSCODE_TUNE`, and an optional
  `TRANSCODE_MAXRATE_KBPS`/`TRANSCODE_BUFSIZE_KBPS` VBV ceiling, replacing
  `FFMPEG_PRESET`/`FFMPEG_CRF`). The subtitle burn-in was ruled out as the
  cause: nothing in the filter graph scales or converts, so there is no
  `-sws_flags` to add. Measured cost on a 60 s 1080p excerpt with subtitles
  burned in: 2.6x the CPU of the old settings for 3% more bitrate.
- 2026-09-11 — Continue watching lists any episode with an in-progress
  position, completed or not (rewatches). The shelf's rule is the saved
  position alone: ≥ 30 s in and short of the tighter of 95 % and the last
  minute, ordered by `updated_at` desc, and `/api/episodes/{id}/play` now
  returns `resume_position` for a completed row as well. The owner rewatched a
  watched episode, stopped at the midpoint, and Home had nothing to offer.
  Completion's other meanings — the MAL push, the once-only list advance, the
  watched marks — are untouched.
- 2026-09-11 — `AnimeSummary` also gained `popularity` and `average_score`
  (existing columns, no migration). Unlike `genres`/`banner_url`/`studio` these
  are real summary columns — both are in AniList's search fragment — so a card
  carries them straight off a search. Noted while doing it: the three captured
  AniList fixtures predate the 2026-09-10 fragment change and carry neither, so
  they read as null in every AniList-driven test until
  `scripts/capture_anilist.py` can run again (AniList has been 403
  "temporarily disabled" all day).
- 2026-09-12 — M15.5 part 1 landed: the offline catalogue import (§5.0a).
  Three tables (`offline_anime`, `offline_ids`, `offline_imports`), a weekly
  job, a Monday 03:30 UTC cron with a run-now-if-never-imported startup probe,
  `arc.cli import-catalogue`, and `GET /api/catalogue/offline`. Decisions made
  in the doing: **replace with `DELETE`, not `TRUNCATE`** (an `ACCESS
  EXCLUSIVE` lock would block the readers this table exists for); **sha256 of
  the downloaded file** as the skip condition rather than the release tag,
  because a tag tells you nothing about a file served from a branch; **the two
  sources fail independently** and the job raises only when both did;
  **`compression.zstd` from the 3.14 standard library**, so a 62 MB dataset
  costs no new dependency; **`search_text` denormalised with a pg_trgm GIN
  index** (`CREATE EXTENSION` in the migration — measured: an `ILIKE '%…%'`
  over 41,537 rows is a 1.9 ms bitmap index scan); and **`offline_ids` kept
  separate from `offline_anime`**, because they are two files with two
  cadences and two coverages, and joining them at import time would mean
  choosing which side's absence wins. Nothing reads either table yet.
- 2026-09-12 — M15.5 part 2 landed: TMDB enrichment (§5.8, `services/tmdb/`).
  Reached by id through `offline_ids` only — AniList publishes no TMDB id — and
  held to cache rule 3 one source further down: it fills `banner_url`,
  `cover_large_url`, `episodes.still_url`/`title` and `credits` where they are
  null, never touches `cover_url`, and never a column `detail_source = anilist`
  has filled, however short that answer is. Season from
  `offline_ids.tmdb_season`, else the air-date year plus the closest episode
  count; no plausible season means art without stills, because a still from the
  wrong cour is worse than none. Crew from `aggregate_credits` with an
  exact-match job table and an episode-count ranking, since TMDB credits
  twenty-two people as "Director" on two episodes each. Nightly
  `tmdb_enrich_all` at 04:10 UTC plus an on-demand enqueue from
  `catalog_refresh`, deduplicated on `tmdb_enrich:<anime_id>`. `TMDB_API_KEY`
  unset is a *warning*, not an error: the job no-ops and the deployment is
  complete without it. `/api/health` gained `tmdb_enabled`, which is what the
  Home footer's TMDB attribution line follows.

- 2026-09-12 — AniList staff roles are matched **whole** against a table of
  known spellings (`anilist/extras.py::ROLE_CREDITS`), replacing the keyword +
  qualifier-blocklist matcher. AniList's vocabulary builds new jobs by adding
  words to an existing one, so a blocklist is a race the credit always loses:
  a re-capture of the Frieren fixture brought "Action Director" (read as the
  director) and "Original Work Assistance" (read as the author), neither of
  which the list knew. A role AniList spells in a way the table does not know
  is dropped, as an unmapped role always was; a combined credit
  ("Director, Series Composition") is split on `,` `/` `&` `and` and each half
  matched in its own right. The six credits and their order are unchanged.
- 2026-09-12 — **TMDB art for the hero, not only for followed shows** (owner:
  "make sure we are using the new art from TMDB, the hero posters are still
  bad"). The nightly sweep only ever selected *followed* shows, and the Home
  hero offers shows the viewer does not follow — recommendation picks and the
  current season — so on the dev database 203 of Summer 2026's 210 rows had no
  banner and all 210 had no `cover_large_url`, 68 of them mapped to a TMDB id
  nothing would ever fetch. `tmdb_enrich_all` now runs a second pass over this
  and next season's mapped shows that lack key art, ranked by `popularity DESC
  NULLS LAST`, and `GET /api/home` queues the same thing for the top 12 shows
  of the hero's own pool that have no artwork at all. Both use a new
  **art-only** mode (`{"art_only": true}`): one `/tv/{id}` for the backdrop and
  the poster, no season and no credits call, because stills and crew are for a
  page somebody opens rather than for a frame they scroll past. `SWEEP_LIMIT`
  200 → 300 so a season (~200 shows) cannot be crowded out by the followed
  pass. Rule 3 is untouched: TMDB still only fills nulls, and the one dedupe
  key per show means the richer followed job always wins. The client needed no
  change — `HeroFrame` already prefers `banner_url` → `cover_large_url` →
  `cover_url` and clamps a 16:9 backdrop to its 21:9 floor, which crops it
  rather than letterboxing it.
- 2026-09-12 — **Airing sanity rule** (§5.0, owner). `catalog/airing.py` now
  reads two impossible-data rules over the stored dates: a `FINISHED` show has
  no future episodes, and an episode dated after a higher-numbered one is
  flagged estimated and airs with its neighbour. Both are derivations — the
  stored `air_at` is never rewritten, so a corrected upstream still lands — and
  both reach every caller through `aired_through`/`is_aired`, which the show
  page, behind-by, the acquisition window and `aired_episodes` already shared.
  Two places that read air times *outside* that pair were moved onto the same
  reading: behind-by's `latest_aired_at` (through `effective_air_at`) and the
  schedule's weekday placement, which now takes the last episode's date rather
  than `max(air_at)` so a stray date cannot move a show to another weekday. The
  cost is one behaviour change: an episode genuinely delayed past a later one
  is now wanted with it rather than left behind, which is the better failure —
  broadcasts do not overtake each other, so the case is a typo far more often
  than it is a delay.
- 2026-09-12 — **Interactive AniList calls do not sleep off a 429** (§6, owner).
  `AniListClient(wait_on_rate_limit=False)` raises `AniListRateLimited` instead
  of waiting out `Retry-After`; `AniListSource` maps it to a new
  `SourceRateLimited(SourceUnavailable)`, which `CatalogService` falls back on
  like any unavailability but deliberately does **not** open the breaker for
  300 s — a burst limit clears in seconds and costs no timeout to discover, so
  standing AniList down for five minutes would be the larger outage. The client
  keeps a per-instance "rate-limited until" so the next interactive call inside
  the window skips the request entirely. `arc/main.py` passes `False` (a user
  is waiting on every call the app's catalogue makes); the worker's
  `catalog_for()` keeps the wait, having nowhere better to be. Found when a
  search sat for 3 s before falling back to MAL.
- 2026-09-12 — The httpx logger is held at WARNING: it prints request URLs with query strings, and the TMDB key rides in one (orchestrator, small call).
- 2026-09-12 — **The Continue watching card frames a poster instead of zooming
  into a banner** (owner: "continue watching posters need adjustment"; §2,
  §5.8). The 16:9 episode card fell back to the show's `banner_url` when the
  episode had no still, and an AniList banner is ~1900 × 399: `object-cover` in
  a 279 × 157 box showed a 3× zoom of a sliver of it. The card's art order is
  now still → banner *only if its measured ratio is ≤ 2.2* (a TMDB backdrop
  passes, an AniList strip does not) → the poster treatment, which is
  `HeroFrame`'s poster hero extracted into `ui/PosterWash.tsx` and shared by
  both. The ratio comes from `Artwork`'s `onNaturalSize` on an off-frame copy,
  and the poster treatment holds the card until it is known, so nothing flashes.
  The root cause of the missing still was the enrichment's eligibility rule:
  TMDB stills only ever reached shows on somebody's *list*, and this one was
  being watched off-list. A show is now worth a full enrichment if anyone has
  `watch_progress` on an episode of it or Arc holds a ready episode of it, and
  `GET /api/home` queues a full `tmdb_enrich` (bounded at 8, same dedupe key,
  before the hero's art-only pass) for each shelf card whose episode has no
  still. `lib/anime.ts::heroArt` went with it — nothing else used it.
- 2026-09-12 — **The hero is one fixed 21:9 frame on every slide** (owner: "all
  heroes in the homepage need to be in the same size"; §2). This reverses the
  adaptive frame decided earlier the same day: sizing the frame to the banner's
  own ratio (clamped to [21/9, 3.6]) meant a 16:9 backdrop landed on 21:9 and
  an AniList strip on 3.6:1, so Watch Now's carousel changed height between
  slides. The frame is 21:9 again, and the *treatment inside it* absorbs the
  difference, exactly as the episode card already did: a banner with a measured
  ratio ≤ 2.6 fills the frame with `object-cover`, anything wider takes the
  `PosterWash` treatment (the banner itself becomes the wash ground when the
  show has no poster). The ratio is measured off-frame, so the wash — not a
  zoomed strip — is what holds the frame until it is known. The off-frame
  measurement moved out of `pages/Home.tsx` into `ui/AspectProbe.tsx` and is
  now shared by the hero and the episode card; it reports a ratio rather than a
  size, which is a number React's state can bail out of re-rendering for.
  `Artwork.aspect` (the inline measured ratio) had no callers left and was
  removed with the rest of the adaptive code; `onNaturalSize` stays, since the
  probe is what reads it. `PosterWash` gained `ground` (what to blur, when it
  is not the poster). The show page hero keeps the same behaviour — it uses the same
  component and has no reason to differ.
- 2026-09-12 — "Try episode 1" (FR-A8, M16) is a **flag on `wants`**, not a
  table of its own. A sample is an ordinary want in every respect that costs
  anything — one row per (user, episode), merged across users, the same episode
  state machine, the same FR-T2 drop, the same FR-T1 grace — and the only thing
  that differs is who justifies it: the reconciler derives every other want
  from a list it can re-read, and cannot derive this one from anything, so the
  row says so itself. A `samples` table would have meant a second source of
  "does this episode have a live want?" in `_start_searches` and in retention,
  which is the one question those two must never answer differently. The two
  routes live on the anime router (it is the show page's button) over
  `services/acquisition/samples.py`, which is import-light enough for a request
  path: it reaches `wants` and `catalog.airing` and nothing heavier.
- 2026-09-13 — The sample routes act on the episode inside the request (owner,
  on seeing it in the browser), through two helpers factored out of
  `_start_searches` — `start_search()` and `release_if_unwanted()` — rather
  than by enqueueing `compute_wants` alone. The enqueue-only version was
  correct and useless: the row a person had just pressed said "Not fetched" for
  up to fifteen minutes, and for ever while acquisition was paused. Extracting
  the reconciler's own per-episode decisions instead of copying them keeps one
  answer to "may this episode be searched for yet", which matters most for the
  `UNAVAILABLE_RETRY` gate — the sample path deliberately skips it
  (`retry_now`), and that is a decision visible at the one call site rather
  than a second copy of the rule that drifts. `SampleOut` gained `state` so the
  client can render the row from the response it already has; the mutation
  writes it into the cached detail and the invalidation behind it confirms it.
- 2026-09-13 — The Nyaa query builder asks by the **head of the title** as well
  as the whole of it (FR-A4), and `MAX_QUERIES` rises 5 → 6 so an unmarked
  title with a subtitle keeps its bare form behind the two head forms. The
  evidence: on 2026-09-12 22:20 the worker ran all three of its forms for
  *Rakudai Kenja no Gakuin Musou: Nidome no Tensei, S-Rank Cheat Majutsushi
  Bouken-roku* (english *From Overshadowed to Overpowered: Second
  Reincarnation of a Talentless Sage*, no season marker) and every one returned
  0 results, so episode 1 went onto the six-hour retry schedule; by hand the
  same night `Rakudai Kenja no Gakuin Musou 01` and `Rakudai Kenja no Gakuin
  Musou - 01` each returned 9 releases and `From Overshadowed to Overpowered
  01` returned 0. Nyaa ANDs every word and groups name a show by its head, so a
  nine-word catalogue title is not a query at all — the `_short_forms` fix only
  covered the case where the *season marker* is what diverges, and this is the
  case where the *subtitle* is. A separator counts only with whitespace on one
  side, which is what keeps `Re:Zero kara Hajimeru Isekai Seikatsu` from being
  asked for as `Re`. Nothing in the filter changed: the 0.90 asymmetric
  `title_score` rejects a release that merely shares the head (its extra tokens
  are in none of the entry's own titles) and the season-agreement check rejects
  a later season, and those two are the entire safety of a broad query. The one
  thing they cannot catch is the reverse direction, so head forms are not asked
  for an entry with a `PREQUEL` relation: a release named by the bare head is
  most likely the first season and an unmarked sequel — one whose title names
  an arc rather than a season, *Made in Abyss: Retsujitsu no Ougonkyou* — cannot
  be told apart from it by season agreement, while the shorter release name is
  exactly what `title_score` reads as a group abbreviating an official title. An
  entry with no relations stored keeps the head forms: a missing list is not
  evidence of a prequel, and those are the rows Arc knows least about.
- 2026-09-13 — **A batch is never picked, and a range or a marker is what makes
  one** (§5.2a, §6, FR-A4). One production acquisition run fetched seven batches,
  the first of them 6.3 GB of *Dagashi Kashi* season 2 — all twelve episodes
  transcoded for the one or two somebody wanted. Every one of them parsed as
  `kind=episode`, episode 1, and the filter keeps exactly that. Two holes, both
  in the parser: anitopy reports `- 01 ~ 12` as episode `01` and stops, and the
  loose range re-read was swallowed by the show's own trailing number (the
  regex matched `2 - 01` of `Dagashi Kashi 2 - 01 ~ 12` first, a range counting
  down, and `finditer` resumed past the real one); and a `[BATCH]` marker was
  consulted only when the name carried no episode number at all, which is never
  true of a batch that names the first episode of its run. Now a dedicated
  episode-range pattern is read at the episode position *before* anitopy's
  answer is trusted, and a batch marker (`BATCH`, `Season Pack`) is a batch
  whatever the numbers say. The `Complete` family is gated on the name naming
  no single episode (owner follow-up the same day): the word is also what a
  fansub shouts on the last episode of a run — the same claim `END` makes, and
  the reason `_END_RE` carries it — so `[Group] Show - 12 [COMPLETE]` is
  episode 12 and `[Group] Show [Complete]` is a batch. Both ends of a range must
  be zero-padded or `E`-prefixed and count up from at least 1 — which is what
  keeps `Ranma 1-2` a name, `1920x1080` a resolution, `10-bit` a bit depth,
  `01v2` a version, `2024-05-10` a date and `Mob Psycho 100 - 07` an episode —
  and the range has to be the last thing before the tags and not a pair of
  years, so `Chihayafuru - 01 - 100 Poems` is episode 1 and `Cowboy Bebop
  1998-1999` is an airing span; those last two also gate anitopy's own range
  answers, which is where both of those had been read as runs. The separator
  set includes the wave dash `〜` and the fullwidth `～` a Japanese raw writes,
  and a run written that way is taken off the title too (anitopy leaves it
  there), targeted by the file's own two numbers so *86* keeps its name. A padded two-episode pack **is** a batch
  (`[RH] Fukigen na Mononokean - 01-02`): it is an episode nobody asked for.
  `MIN_BATCH_SPAN` still governs the unpadded fallbacks only. The corpus carries
  all seven names plus four single-episode controls from the same groups and
  shows (247 names at the time, 100 % on episode+kind and title_key), and `acceptable()`
  now logs the sentence behind every rejection, the batch one first.
- 2026-09-13 — `AspectProbe` loads its off-frame copy **eagerly**. The probe
  sits in a 0×0 box, and Chrome does not fetch a `loading="lazy"` image that
  has no box to scroll into view, so the hero's banner aspect was never
  reported and every hero whose banner was not already cached by another
  card stayed on the blurred-poster fallback (owner spotted it on Watch Now,
  Saga of Tanya the Evil II, which has a 1280×720 TMDB backdrop). One
  attribute; the rule that decides banner-vs-wash is unchanged.
- 2026-09-13 — **`anime.backdrop_url`: a column TMDB owns, because the design
  cannot show AniList's banner** (owner; spec.md §10, "Hero art"; §4, §5.8,
  §5b). AniList's `bannerImage` is a 1900×400 strip — 4.75:1 — and nothing in
  the M15 grammar renders one as a picture: `HeroFrame` refuses a banner wider
  than 2.6:1 and `EpisodeArt` one wider than 2.2:1, both falling back to the
  blurred-poster wash. TMDB's backdrop is 16:9 and is what both frames want,
  but the enrichment could only write `banner_url` where it was null (cache
  rule 3) and an AniList refresh would overwrite it with the strip anyway — so
  every show AniList reached first sat on the wash for good (dev: Tanya S2,
  Villager of Level 999, Magilumiere S2). The new column is written **only** by
  the TMDB enrichment, and there whenever TMDB's answer differs from what is
  stored — the one place TMDB may overwrite itself, since no other source can
  put anything there to lose. `bannerArt` in `lib/anime.ts` returns it ahead of
  `banner_url` and every hero and card already went through that one function,
  so no component changed. A null `backdrop_url` on a mapped show is a hole
  (`_missing_key_art`), which is what backfills the existing rows through the
  nightly sweep, the refresh hook and the sample route; the Home hero's own
  enqueue now asks only about the backdrop (`_missing_hero_art`), replacing
  "no artwork at all" — a strip and a poster was art the frame could not use.
  Chosen over letting TMDB overwrite `banner_url`, which the refresh would
  undo, and over teaching the frames to letterbox a strip, which is a 4.75:1
  picture in a 21:9 hole either way. Migration `0aa6beaab5ed`, nullable, no
  backfill.
- 2026-09-13 — **Stalls, one attempt per release, cancels, and the download
  queue** (owner, spec §10). Four changes to acquisition, all of them the same
  lesson twice: Arc knew what it had *started* and nothing about whether it was
  getting anywhere.
  1. `poll_qbit` now gives up on a torrent that is going nowhere
     (`jobs.stall_reason`, §5.1a): `metaDL` past `STALL_METADATA_MINUTES` (60),
     or no bytes / an empty swarm past `STALL_NO_BYTES_HOURS` (6). Row marked
     `stalled` and episode `unavailable` onto FR-A6's schedule, flushed, then
     deleted with its files — that order so a failed delete is retried rather
     than forgotten. The rule needed no new column: it reads the client's own
     `time_active` (**not** `torrents.added_at`, which with a bounded queue
     makes a torrent's first active minute look like nine hours of failure),
     and it calls a swarm empty only on the tracker's `num_complete`/
     `num_incomplete` (the connected `num_seeds`/`num_leechs` are 0 all the
     time on healthy torrents). Guarded further by an **allow-list of states**
     plus `dlspeed == 0`, because `queuedDL` (most of the queue for hours after
     an import) and `stoppedDL` (297 in production) make no progress correctly.
     A row carrying a decision never moves its episode again, or a stalled
     attempt would drag the retry that replaced it back to `unavailable`.
  2. `_pick` skips any candidate whose hash already has a `torrents` row, and
     the Nyaa filter rejects 0 seeders outright. `search_release` is one
     transaction, so a row *means* "tried and failed"; without this the same
     dead magnet was re-added on every retry.
  3. A `downloading` episode whose last want has gone is cancelled: new state
     edge `downloading → not_wanted`, torrents marked `cancelled`, and one
     `qbit_cancel` job per episode to do the deleting. The job rather than a
     loop in `compute_wants` because the reconciler holds a transaction and
     because an unreachable client must not fail a reconciliation; the job
     deletes only rows marked `cancelled`, so a re-wanted episode's new
     release survives, and the reconciler leaves alone any row that already
     carries a decision (a `rejected` one is holding a file in review).
     After a successful delete the rows themselves go, because `_pick` bars
     every hash that has one and a cancel is not a failed attempt.
     `downloaded` onwards stays retention's (FR-T1), and `cancel_sample`
     (FR-A8) goes through the same helpers.
  4. `qbit_apply_policy` writes the **queue** policy alongside the seeding one
     (`queueing_enabled`, `QBIT_MAX_ACTIVE_DOWNLOADS` 8,
     `QBIT_MAX_ACTIVE_TORRENTS` 12, and `dont_count_slow_torrents` with
     deliberate thresholds — 2 KiB/s either way, 300 s — so an ordinary lull
     costs no slot and a dead torrent stops blocking the queue five minutes
     in; the queue still only *counts*, never removes). The owner had
     raised these by hand on the production client; a container restart would
     have silently put them back to qBittorrent's 3 and 5.
- 2026-09-13 — **Dormant imports as built** (FR-A9). `list_entries.activated_at`
  (nullable, TZ, write-once, never cleared) is the stamp; the rule is a leaf
  module, `arc/services/acquisition/dormancy.py`, with `activate()`,
  `is_dormant(entry, *, airing)` and `REASON_DORMANT`. A leaf because
  `catalog.lists` — one of its writers — cannot import
  `acquisition.wants` without closing an import cycle through `catalog.airing`,
  and `is_dormant` takes a boolean rather than the `Anime` row for the same
  reason: "is it airing?" is the catalogue's question. `compute_wants` skips a
  dormant entry before the window and keeps its (user, show) out of `wanting`,
  so its wants shelve, its searches release and its downloads cancel through
  the paths that already existed. Migration `3b7c41e9d2af` adds the column and
  backfills `activated_at = updated_at` where `updated_by = 'arc' OR
  mal_synced_at IS NULL` — the first clause for a row whose last change was
  Arc's, the second for an Arc-made row a later import overwrote (`updated_by`
  only remembers the last writer, and an import does not set `mal_synced_at`).
  The one shape neither clause can tell from an import — Arc-made, then changed
  on MAL, then successfully pushed — goes dormant and costs one press of "Fetch
  this show", which is a far smaller error than the other direction.
  `ListEntryOut` gained `activated_at` and a derived `dormant`, built through
  `ListEntryOut.build(entry, anime_status=…)` rather than `model_validate` at
  every call site (the list index and PUT, the show detail, the schedule's
  "behind on" rows), because the airing half of the rule is not on the entry.
- 2026-09-13 — **Storage guard as built** (FR-T6). `arc/services/storage.py` is
  a new leaf holding the one free-space measurement (the walk-up rule moved out
  of `arc/api/retention.py`'s private `_disk_usage`, which a service could not
  import), answering `None` rather than zeros when the filesystem cannot be
  read at all — "no free space" and "I could not look" are different facts, and
  only the first may hold acquisition. `acquisition.rules` gained the
  `min_free_gb` reader, the pure `storage_hold(free, floor)` and
  `is_storage_held(session, settings)` (the syscall on a worker thread, the
  unmeasurable case logged once). `compute_wants` now takes an optional
  `settings` — the only thing it is for — and passes a `held` flag to
  `_start_searches`, which skips the *starting* branch and nothing else;
  `search_release` reuses `_requeue_paused` with `HELD_LOG`. Seeded by
  migration `5e0a92c7b431`, editable in the rules editor, reported on
  `GET /api/acquisition/status` as `storage_held`/`free_bytes`/`min_free_bytes`
  from the same measurement and the same rule.
- 2026-09-13 — **Per-user slot cap as built** (FR-A10). The owner asked for
  "both" — dormant imports *and* a cap on what an activated list starts at
  once. `compute_wants`'s first half became `_plan_wants`, one pass that reads
  the entries, the episodes, the completions and the live wants and answers a
  `_Plan` (desired, wanting, dormant, waiting-per-user, fetching-per-user, K);
  `compute_wants` reconciles it and `slot_view` narrows it to one user for the
  API, so the show page's "waiting" and the reconciler's "creates no wants" are
  the same predicate rather than two that agree most of the time. The rule
  itself is the pure `slots.assign_slots`, a leaf beside `dormancy` for the same
  reason: both sides ask it the same question. The two definitions that took the
  argument: a slot is occupied by a live non-sample want on an episode that is
  neither `ready` nor `unavailable` nor `failed` (so neither a pile of
  watched-later episodes nor five shows FR-A6 has given up on can hold a slot
  for ever — the second was a review blocker), and only a **hungry** show
  competes for a free one (so an all-`ready` show hands its slot to the next
  show rather than keeping it for nothing). The other review blocker: a held-back
  show contributes nothing and `_reconcile` is told not to touch its rows,
  rather than the first version's "window ∩ live wants", which deleted a
  stale-dropped want and with it retention's grace anchor. The API pays one pass
  over the caller's list on the show page only — the same bargain `mal_sync`
  makes — and `GET /api/list`, the schedule and the home page leave the three
  new `ListEntryOut` fields at their "nothing to say" defaults rather than
  paying it per row. `GET /api/acquisition/status` gained
  `waiting_shows`/`slot_cap_k`; the rules editor gained "Shows fetching at once
  (per user)"; the show page gained one muted line and deliberately **no
  button**, because unlike a dormant entry there is nothing the viewer could
  press that would be honest.
- 2026-09-13 — **Shelves scroll for mouse users** (owner, dogfooding in
  Chrome). A `Shelf` was an `overflow-x-auto snap-x snap-mandatory` strip with
  a hidden scrollbar: perfect with a trackpad or a thumb, and with a mouse
  there was nothing to grab — the wheel scrolls the page and only Shift+wheel
  moved the rail. Rejected: hijacking the wheel (a vertical gesture that moves
  something sideways is the one scroll behaviour people hate, and it steals the
  page's own scroll on a tall page), and a visible scrollbar (a 12px grey bar
  under every rail is not this design). Chosen: **drag-to-scroll for mouse
  pointers plus arrows at the two edges on hover**, both in the shared
  component, so Watch Now, the show page's franchise rail and anything added
  later get them at once. Details in §3's client-shell section; the hero's
  glass circle moved to `styles.GLASS_CIRCLE` so the arrows and the carousel's
  ‹ › are literally the same control.
- 2026-09-13 — **The hero shows a known backdrop immediately** (owner,
  dogfooding in Safari on production). Every show in the season now has a TMDB
  backdrop, and the hero still flashed the blurred-poster wash — "semi-
  transparent posters" — on every one of its eight-second rotations. Cause:
  shape was measured per frame (`AspectProbe`) and held in that frame's own
  `useState`, so each slide, and each re-visit of Home, started at "shape
  unknown", which is the wash, and swapped to the picture once the probe
  answered. Three fixes, all client-side. **Trust the column**: `heroArt` in
  `lib/anime.ts` returns the url *and* `16/9` when the art came from
  `backdrop_url`, and `HeroFrame` takes it as `bannerAspect` — no probe, no
  wash, right on the first render; `trustedAspect` recognises
  `image.tmdb.org/t/p/…` for a caller that still passes a bare url. The show
  page's hero and Watch Now's 16:9 episode card (`EpisodeArt`) go through the
  same pair, so neither washes a poster for one paint over art the catalogue
  has already described. **Remember measurements**: the per-frame `useState`
  became a module-level `Map<url, ratio>` with subscribers (`ui/aspect.ts`,
  read synchronously on the first render), and Watch Now probes all six slides
  when the line-up is known rather than one per rotation. **Warm the pixels**:
  the next slide's image is fetched an interval ahead, one slide only.
  Rejected: dropping the probe and trusting every url's host (AniList serves
  the 4.75:1 strip and the 2:3 cover from one host, so the strip would be
  back in the frame), and keying the frame per slide to force a fresh mount
  (a remount paints an empty frame, which is the flash again). The wash
  stays the fallback for art nobody has measured and for a probe that never
  answers — a frame is never blank. Details in §3's client-shell section.
- 2026-09-13 — **A worker restart no longer orphans the job it was running**
  (owner, dogfooding on production; M16 batch 2). Transcode job 927 started
  13:30, the worker container was restarted for a deploy at 13:43, its ffmpeg
  died with it, and the row stayed `running` under the dead container's lock
  (`locked_by = "<old container id>:1"`). Nothing was going to touch it:
  `requeue_stale` only reclaims locks older than `WORKER_STALE_AFTER` (2 h)
  and the start-up sweep used the same threshold, so the episode would have
  sat in `preparing` until 15:43. The orchestrator requeued it by hand. Two
  changes, both in §2. **Reclaim by identity, not by age**: at start-up,
  before the first claim, `requeue_orphans` returns every `running` job whose
  `locked_by` is not this process's identity — regardless of `locked_at` —
  because Arc runs one worker per deployment (§8) and any other lock is held
  by a process that no longer exists. `requeue_stale` stays as the periodic
  backstop for a crash of the *current* worker's in-process task, and both now
  share one `_reclaim` helper that returns the ids it moved so the log names
  them. **Make the graceful shutdown actually run**: the drain already
  cancelled in-flight jobs and reset their rows, but `WORKER_DRAIN_TIMEOUT`
  was 30 s while the worker container had no `stop_grace_period` at all —
  Docker's own default is 10 s, so the SIGKILL landed mid-drain and none of it
  happened. The grace is now 10 s against a `stop_grace_period` of 15 s, with
  a test reading the compose file so the pair cannot drift; the claim loop also
  rechecks the stop event after taking a concurrency slot, so no job is started
  after the signal. A `running` row with a null `locked_by` is reclaimed too —
  it should not exist, and the age sweep needs a `locked_at` to compare, so
  nothing else would ever pick it up. Transcode needed no change: each run
  sweeps every `<episode>.tmp-*` for the episode before it encodes, so a
  re-run of the *same* job id after an orphan discards its own half-written
  staging directory rather than encoding into it (now pinned by a test).
  Rejected: a shorter `WORKER_STALE_AFTER` (it bounds silence during a
  three-hour encode and cannot also be a deploy's reaction time), and a
  separate `WORKER_SHUTDOWN_GRACE_SECONDS` (`WORKER_DRAIN_TIMEOUT` already
  *is* the shutdown grace; two knobs for one window is how they disagree).
- 2026-09-13 — **Watched state derived from list progress** (FR-W5, owner,
  M16 batch 2; §5.5a, §5.7, §5b). `EpisodeOut` is the single point at which
  the rule is applied — `watched = completed row OR number <= list progress` —
  and it now also carries `watched_source` (`arc` | `progress` | null),
  because only Arc's own completion can be un-marked and a "Unwatch" button
  that clears nothing was what the owner pressed on an imported list. The
  callers hand it the two facts and nothing else recomputes them: the show
  page from the entry it already loaded, Home from one extra
  `list_progress_for` query for every shelf at once, `/play` from a
  primary-key read. Retention gains the matching anchor —
  `list_entries.updated_at` of any user whose progress covers the episode —
  which is deliberately an approximation (the column moves for any change to
  the row and nothing records *when* progress passed episode 4), errs late,
  which for a deletion is the right way to err, and is clamped to the age of
  the bytes so a re-fetched episode gets a grace period of its own rather than
  being swept within the hour under a months-old imported stamp. The rule
  itself lives in `playback/watched.py`, a leaf both the API and the
  acquisition reconciler import, so the per-episode mark and the window's
  boundary cannot drift apart. The manual mark keeps going
  down `record_progress`'s own path rather than a parallel one, so "mark N"
  and "reach 90 % of N" are the same event including the auto-complete; and
  auto-complete writes the status only on an advance that reaches a **known**
  count on a **FINISHED** show, which is what keeps Arc from telling
  MyAnimeList a still-airing season is over. Considered and rejected: writing
  synthetic completion rows for 1…N-1 (eight wrong `completed_at` values, and
  retention measures its grace from that column), and a new
  `progress_passed_at` column on `list_entries` (a migration and a write on
  every import for a day or two of accuracy on episodes nobody will watch).
  One consequence worth writing down, from the review: the un-mark no longer
  stops FR-T1's clock on an episode the list still covers — clearing
  `completed_at` removes that user's completion, but the progress anchor
  remains, which is the honest reading of "un-marking never lowers progress".
- 2026-09-13 — **Un-watch lowers progress; any status auto-completes** (owner,
  after the batch-2 review; §5.5, §5.5a, §5b, spec FR-S4/FR-M4/FR-M7/FR-W5).
  The first is a consequence of FR-W5 that only showed up once the marks came
  off the list: with `watched` derived from `list_entries.progress`, clearing a
  completion row changed nothing a viewer could see, so there was no way to
  correct a mark. `DELETE …/watched` now runs `progress._retreat_list` —
  progress to N−1 when the list stands at N, `updated_by = arc`, `mal_dirty`,
  `activated_at`, one `compute_wants`, and one `progress` write log row with
  cause **`manual`** and the previous value. `sync._guard` is **unchanged**:
  it refuses a lowering progress write whose cause is `watch` and allows an
  explicit edit, so the exception is a property of the row rather than of the
  endpoint, and `tests/test_mal_guard.py` still holds the set of modules that
  may write such a row to four events. `watched_source` absorbs the
  actionability question — `arc` at or above the progress, `progress` below it
  — rather than gaining an `unwatchable` sibling, because the client asks one
  question and a boolean that always tracks another field eventually does not.
  Rejected: lowering to N−1 on *any* un-mark (it would assert something about
  the episodes in between that nobody said) and rolling the auto-completed
  status back with it (the mirror of the argument that lets Arc set it: the
  word is the viewer's). The second decision is the existing behaviour made
  explicit and tested — `on_hold` and `dropped` complete too.
- 2026-09-13 — **The current week's grid is a calendar** (FR-C3, M16 batch 2).
  The schedule's membership rule was one query — the rows tagged with the
  season being viewed — and that is the wrong question for the current week: a
  two-cour show carries the season it *started* in, so Slime Season 4 (episode
  23 on Friday 2026-09-18, `SPRING 2026`) was nowhere on the Summer grid. The
  current season now merges a second, bounded query, `airing_this_week` —
  `RELEASING`, weekly format, an air time within 7 days from the cached
  `next_airing` blob or from `episodes.air_at` — with the season's own rows.
  Prev/next views are left alone, because they are a catalogue browse and
  "what is on this week" is meaningless three seasons back. The two statements
  live in `arc/services/catalog/schedule.py` beside the placement rule (the
  module's promise is now "pure functions, statements built and never
  executed"), so membership and placement are read in one place and the router
  stays a session. Rejected: filtering the season query by air time instead
  (it would drop the season's announced and finished rows, which the page is
  also for); rewriting `anime.season` on a continuation (the catalogue's fact,
  and the show page and the recommender both read it); and deriving the caveat
  client-side by comparing the row's season with the page's (it answers the
  wrong question for a row with no season, and the server already knows which
  rows it carried in — hence `ScheduleEntry.carried_over`).
- 2026-09-13 — **The show page asks for its own episode stills** (§5.8, M16
  batch 2). Stills come only from the TMDB enrichment, and the three things
  that asked for one on demand were Watch Now's shelves, the sample button and
  the nightly sweep — none of which reaches a series the viewer neither
  follows nor has a file for. Opening its page showed fourteen striped
  placeholders and asked nobody anything (owner, on several series pages).
  `GET /api/anime/{id}` now queues the same `enqueue_show_enrichment` the
  sample route does, behind the same three gates (a `TMDB_API_KEY`, the id map
  reaching the show, a hole left to fill), in the commit the route already
  makes, and waits for nothing. It also answers `tmdb_mapped`, from one lookup
  it needs anyway: the client polls the detail every 5 s for 30 s while a
  *mapped* show has an aired episode with no still — so the pictures the open
  just queued arrive without a reload — and never polls an unmapped one, and
  the episode list carries one muted line, "No episode pictures for this
  show", exactly where `tmdb_mapped` is false or `/api/health` reports no key.
  Rejected: filling the rows with the show's own art (the same banner cropped
  fourteen times is fourteen pictures of nothing, which is why `stillArt` has
  no fallback); waiting on the enrichment inside the request (three TMDB round
  trips in a page load, to save a five-second poll); polling on a count of
  tries rather than a window (the same half-minute, with state to keep); and
  letting the client derive "no pictures" from a null still alone, which is
  true of every unaired episode and of every show whose enrichment has simply
  not run yet.
- 2026-09-13 — **The site updates itself when episodes change state** (§5.9,
  M16 batch 2). A signed-in tab learns about the shows that matter to it
  without a manual refresh: a new "Ready to watch" tile, a row flipping to
  Ready or Downloading, a still arriving. No notifications and no sound, and
  **polling stays** — every interval in `anime.ts` is untouched, so the stream
  is an improvement on the latency and never the only way a page learns
  something. Postgres `LISTEN`/`NOTIFY` for the source, because the write is
  in the worker and the tab is on the api: an in-process bus cannot cross that
  and the database is the one thing both already hold a connection to. The
  `pg_notify` is issued **inside the committing transaction** (staged by
  `publish()` on the session, emitted by a `before_commit` listener), so an
  event exists if and only if the write does — which is also what lets the
  synchronous `transition()` publish at all. Fan-out is `GET /api/events`,
  server-sent events behind the ordinary session dependency, one asyncpg
  `LISTEN` connection per api process built lazily and closed by the lifespan.
  Payloads are ids only (`kind`, `anime_id`, `episode_id`, `state`, `ts`): a
  notification reaches every listener, so the client re-asks the endpoints it
  already had rather than being told anything. Rejected: WebSockets (a
  dependency and a protocol for a one-way feed of five fields); a message
  broker (a fifth service on a one-box deploy, for events that must not
  outlive the transaction that caused them); per-user filtering on the server
  (a query per event per stream, to answer a question the client's own cache
  already answers); patching the caches from the event instead of invalidating
  (the client guessing at "is *this* viewer behind", which only the server
  knows); and polling faster, which is what this replaces.
- 2026-09-13 — The Nyaa query builder also asks in the **`SxxEyy` form**, and
  `MAX_QUERIES` rises 6 → 8 so the two new forms do not push a marked entry's
  season short forms off the end (§6, FR-A4). The evidence: *One-Room TA*
  (AniList 205068, romaji *Wollum Jogyonim*, 7 episodes, `FINISHED`) was set to
  watching on production; episodes 1 and 2 went `searching`, all five query
  forms returned 0 results, and the six-hour retry would have repeated that
  forever. Nyaa has the show — `[ToonsHub] One-Room TA S01E02 1080p VIKI
  WEB-DL …`, `[ToonsHub] One-Room TA S01E07 …` and five more singles — named
  the Western way. By hand the same day: `One-Room TA - 01` → 0,
  `One-Room TA 01` → 0, `One-Room TA` → 9. Nyaa ANDs every word of a query and
  `01` is not a word of `S01E01`, so this is a third way the existing forms
  miss: `_short_forms` covers the case where the **season marker** diverges,
  the head forms the case where the **subtitle** does, and this the case where
  the **episode number's own notation** does. The form is `<season-stripped
  base> S<kk>E<nn>` for both the romaji and the english title — so *Mushoku
  Tensei III: Isekai Ittara Honki Dasu* asks `Mushoku Tensei S03E11` and
  *One-Room TA* asks `One-Room TA S01E01` — placed third and fourth, in front
  of the short and head forms, because a show whose groups use this notation
  has nothing at all under the two forms ahead of them. The episode is padded
  to two digits rather than through `pad()`: `SxxEyy` is a scene convention
  with its own width and One Piece is `S01E1089`, never `S01E089`. Nothing in
  the filter changed and nothing needed to: the parser already read `One-Room
  TA S01E07` as episode 7 of season 1 with `title_key` `one room ta` (the
  corpus gained all four production names and stands at 251 at 100 %), the
  0.90 asymmetric `title_score` scores the `(Wollum Jogyonim, Multi-Subs)`
  parenthetical at 1.00 because the extra tokens are the entry's *own* other
  title, and both of the batches Nyaa also carries — `S01E01-03` (a range) and
  `- S01 … [BATCH]` (a season pack) — are rejected as batches before their
  episode number is compared. No `PREQUEL` gate is needed on these forms,
  unlike the head forms: the base is not the head, so a subtitled sequel is
  asked for by its whole name, and where the base *is* bare the form carries
  the season explicitly, which is what the season-agreement check reads.
- 2026-09-14 — **Matching robustness** (M16 batch 2, FR-A3, FR-A4, FR-A7,
  §5.2a, §6, §10). Six changes and one column, all of them from a day of
  production logs rather than from a review of the code.
  (1) **A film is not episode 1 of anything, and a series pack is not a
  film.** `queries()` asked Nyaa for
  `Servamp Movie: Alice in the Garden - 01`, which is a query with no answer,
  and three films — that one, *The Royal Tutor Movie* and *Sword Art Online
  the Movie: Progressive* — sat in `searching` for a day. A `MOVIE` entry, or
  an OVA/ONA the catalogue gives one episode (`nyaa.is_single`), is now asked
  for by **bare title** and filtered as "is this one release of this title":
  the parser's `movie` kind, or no episode number and not a batch, accepted as
  episode 1. The **filter** half of it took two attempts: "no episode number
  and not a batch" is not a claim to be a film, and three whole-series Blu-ray
  packs (`[Judas] Sword Art Online [BD 1080p]`, `[Coalgirls] Servamp (1920x1080
  Blu-ray FLAC)`, `[Coalgirls] Kizumonogatari [BD 1080p]`) said nothing at all
  and were accepted as one — each with a *shorter* title than the entry's,
  which the ordinary asymmetric comparison scores 1.00. So a single now
  requires the parser's `movie`/`special` kind **and** a strict title
  comparison that forgives only the type word, and the year — which most
  releases do not carry — is a bonus check rather than the margin. `episodes ==
  1` guards the OVA half only: a film is a single whatever its count, an OVA
  *series* of four is four numbered releases like any other show. The cost is a
  BD rip that names nothing but its franchise, which is refused; a missing file
  is visible and fixable and the wrong film plays as though it were right.
  (2) **Every full title gets a symbol-stripped variant, at the end.** Nyaa
  ANDs the *tokens* of a query, so `Yarichin☆Bitch-bu` is one token nothing on
  the site holds and `Love Live! Superstar!!` is two that few uploads write;
  `☆ ★ ♪ ♥ ! ? : ; ~ 〜 ～ · ・ — /` each become a space and the runs collapse.
  `MAX_QUERIES` rose 8 → 10 for them. **Where** they sit was the review's
  correction: the first version put each variant immediately behind its own
  form, which reads well and spends the budget on guesses — *Kimetsu no Yaiba:
  Katanakaji no Sato-hen 2nd Season* builds fourteen forms for ten slots and
  lost all four romaji short forms, which are names the catalogue actually
  holds, to variants of the full titles, which are guesses about spelling. So
  the list is now ordered by *how likely a group wrote it*: romaji full,
  english full, romaji `SxxEyy`, romaji short forms, head forms, bare romaji,
  then the english `SxxEyy` and short forms, then the variants of the two full
  titles, then synonyms — and the cap cuts the speculative end. Variants are
  built for the full titles only, for the same reason. The slash is in the
  symbol set although the owner's list did not name it, because a franchise
  written with one is written both ways and the corpus case made it obvious;
  the ordinary hyphen is not, since it is what separates the number from the
  title.
  (3) **A slash is a title character in the parser too** (§5.2a). This was the
  worse half of the same bug: `[SubsPlease] Fate/Zero - 12` parsed as a show
  called `Zero` with no release group, so the 0.90 title filter rejected every
  release of the show and the library sent every file of it to review. The
  first fix *inferred* which kind of slash it was looking at; the review was
  right that an inference here is a bug waiting to happen, so `parse()` takes a
  **`path` flag** and the caller — the only thing that knows — says. Three call
  sites: ingest and the match job pass `path=True`, the Nyaa filter does not.
  (4) **A dub ranks below every subbed candidate** (FR-A3) and sorts *ahead*
  of all four of FR-A3's rules, because a dubbed release is not a worse copy of
  the episode but the episode in the wrong language — and both of the releases
  production picked yesterday (`[Yameii] … [English Dub]` for *SAO*,
  `[KaiDubs] …` for *BOFURI*) won on seeders, which is the third rule doing
  exactly what it says. A ranking and not a filter: when nothing else was
  found, a file somebody can watch beats fourteen days of `searching`, and
  `_pick` logs the sentence when it happens. `Dual Audio` is not a dub — it has
  the original track — and a group whose name *ends* in "dub"/"dubs" is one,
  which is the only thing `[KaiDubs]` ever says about its audio.
  (5) **Up to two synonyms** earn a query of their own, last against the cap,
  and only when neither the synonym nor its own head repeats something already
  asked for. manami's vocabulary is what groups write; the rest of the list is
  a dozen transliterations of the same three words — and, as the review
  noticed, entries like `"Season 2"`, `"Part 2"` and `"2"`, a query for the
  last of which is a query for a quarter of Nyaa. So a synonym also has to be
  a *name*: two words or six characters, and never a bare season marker. The
  floor drops a short native-script synonym too (`進撃の巨人` is five
  characters), which is the same decision the builder already makes about
  `title_native` — one of the names the *filter* compares against, and not one
  Arc asks the english-translated category for.
  (6) **The show page says what the search did** (FR-A7): three nullable
  columns on `episodes` — `last_search_at`, `last_search_forms`,
  `last_search_results` — written on every attempt that reaches Nyaa, and an
  `EpisodeOut.search` object whose `next_at` is the pending `search_release`
  job's `run_after`, read in the same per-page pass as the torrents and
  renditions. The row reads "Searching · 6 forms, 0 results · next try 23:26",
  time in the viewer's zone and 24-hour like the schedule's own, with the same
  sentence as a tooltip; an `unavailable` row keeps its reason instead. The
  pair of counts is the whole point: **zero results is a query problem and a
  full pool with nothing kept is a filter problem**, and a row that says only
  `Searching` for six hours cannot tell an owner which he is looking at. It is
  written even when the episode then goes `unavailable`, which is where
  somebody is most likely to read it, and not at all by a paused or
  storage-held run, which asked nothing.
  And (7) the claims behind all of this now live in
  `tests/fixtures/query_corpus.txt` (§10) rather than in the shape of one unit
  test each: seventeen real cases, offline, each naming the forms that must be
  built, the forms that must not be, and the releases that must be accepted and
  rejected — which is also what caught the series packs of (1) and the
  ordering of (2). **Absolute episode numbering is still out of scope** and is its own
  roadmap item: episode 40 of a two-season franchise really is episode 15 of
  the sequel, and working that out needs the relation graph the matcher walks.
- 2026-09-17 — **The player's end-of-episode flow is two moments, not one**
  (§5.4a, FR-S5, M16 batch 3). The next-episode overlay was raised by
  `newly_completed` — the 90 % completion — so on a 24-minute episode it
  blacked out the picture and asked what to watch next with two and a half
  minutes still to run. Splitting it costs one derived boolean and one
  remembered "no": the completion keeps the client reaction it deserves, a
  four-second `role="status"` pill saying "Marked as watched" with nothing to
  press, and the card moves to where the decision actually is — 1:30 left, or
  the media ending. The card is a panel over a gradient rather than a wash,
  because the episode is still playing underneath it, and `pointer-events-none`
  on the scrim keeps the click-to-pause gesture working through it. Keep
  watching (and Escape) holds for the rest of that playback and no longer; the
  page is keyed on the episode id, so nothing carries into the next one. **No
  server change and no change to FR-S4**: `newly_completed` is still the
  server's once-only answer, which is also why a rewatch says nothing without
  the client owning a rule about rewatches. Nothing auto-advances — the next
  episode stays something the viewer asks for. The ⟲10 / ⟳10 glyphs were
  redrawn in the same pass: one rewind, mirrored, with the digits outside the
  mirrored group.

- 2026-09-17 — **The schedule is three days wide** (FR-C3, owner, M16 batch
  3; client-only, `pages/Schedule.tsx` and two pure helpers in
  `lib/schedule.ts`). Seven columns of the 1180px measure are 158px each, and
  since the current week started carrying every airing show (2026-09-13) that
  was a page of abbreviations. Three columns, starting on today, with chevron
  arrows — the hero's own `GLASS_CIRCLE` — at the ends of the day-and-date
  bar, and left/right arrow keys doing the same from anywhere in the group
  except inside a field, where the arrows belong to the `<select>`. **The API
  did not change**: the whole Monday–Sunday week still arrives in one
  response, the window is a slice of it, and the arrows stop at its ends
  rather than asking for an eighth day. Two things are worth writing down.
  (1) The page keeps an **offset from today**, not a start index, because the
  timezone arrives with the response: a start pinned on the first render would
  be Monday for ever, and an offset lands on today the moment the answer does
  and follows it past midnight on the tick that already existed. (2) `useToday`
  became `useClock` and returns the weekday and the week's dates together —
  they answer the same question and two intervals would tick apart. Dates are
  read in the schedule's zone (at 23:00 UTC on a Sunday a Tokyo viewer is
  already in next week), computed at noon UTC so a clock change cannot move a
  day, and composed as "17 Sep" because `en-GB` spells September "Sept", which
  is a character wider than every other month in a heading that has to line up
  three times across. (3) **A browsed season has no dates and no today**
  (owner, 2026-09-17, correcting the first build): only the live season's grid
  is a real week — it is the one the server fills with every show on air —
  and this week's dates printed over Spring 2026's shows would be a claim
  about when they air. The response does not say whether the season on screen
  is the current one, so `currentSeason`/`isCurrentSeason` repeat
  `services/catalog/seasons.py`'s quarter arithmetic in UTC and the page
  compares seasons rather than reading the URL, which keeps a pinned
  `?year=2026&season=FALL` in Fall 2026 the live week. The list-status control
  keeps its `lg:hidden` rule: the columns are roomier, not infinite, and the
  design's answer for the wide grid is still one tap on the show page.
- 2026-09-17 — **Two Watch Now shelves stop borrowing another shelf's answer**
  (§5b, §5.8, spec FR-W1/FR-W5, owner, M16 batch 3; both found on production).
  The bug is the same twice: a shelf derived from a neighbour's data inherits
  the neighbour's `WHERE` clause.
  **Ready to watch** was `home.new_this_week.filter(ready && !watched &&
  !started)` in `Home.tsx`, so the shelf silently also required "aired in the
  last seven days" — One-Room TA (AniList 205068) finished airing on
  2026-08-27 with two episodes ready, and the page could not show either. It
  is now `services/catalog/progress.ready_to_watch`: `episodes.state = ready`,
  the entry in watching/planned/**on_hold**, `NOT EXISTS` a `watch_progress`
  row past `RESUME_MIN_S` or completed, and `episodes.number >
  list_entries.progress` — FR-W5 read backwards, so the schema's `completed`
  argument is a constant `False` rather than a third round trip. Ordered by
  `renditions.ready_at DESC NULLS LAST, episodes.id DESC` (the *file's* clock,
  since the shelf is about the file) and capped at 20, on a new
  `ready_to_watch` array. The 10 s floor is deliberately looser than continue
  watching's 30 s: `RESUME_MIN_S < CONTINUE_MIN_POSITION_S`, so the two shelves
  can never both offer one episode, and the client's own exclusion by
  `continue_watching` id is gone rather than duplicated. On-hold is in this
  set where `NEW_STATUSES` excludes it — a paused show is exactly the one "the
  file is here" might restart, and it costs one tile, not a week of slots.
  **The This-week tick** was `new_this_week.find(entry => entry.anime.id ===
  id).episode.watched` — an answer about that show's newest aired episode,
  drawn beside a card naming the *next* one, which is why Friday's Slime slot
  read "Episode 23 ✓ Watched" on a list standing at 22. `ScheduleEntry` now
  carries `watched: bool | null`, filled by `api/schedule.watched_marks` only
  for slots whose `next_at` is already past: three queries (the episode ids for
  the `(anime_id, number)` pairs, then `completed_episode_ids` and
  `list_progress_for`) and none at all in the ordinary case, where every slot
  is in the future. `watched_source` is still the only implementation of
  FR-W5. Rejected: computing the tick client-side from `new_this_week` matched
  on episode *number* (it works only while the slot is inside the seven-day
  window, which is a coincidence of `STALE_NEXT_AIRING` being the same seven
  days), and adding `list_progress_for` unconditionally to the schedule route
  (a season is two hundred shows and the answer is wanted for one of them).
  Also this pass: episode art gains its fallback chain (still → `backdrop_url`
  → key visual framed in the 16:9 slot) on both the show page's rows and
  Home's tiles, and the "No episode pictures for this show" caption is gone —
  see §5.8. `PosterWash` gained a `radius` prop and a documented
  `ground={null}` form so the show page can letterbox without the blurred
  ground a fifty-row list would pay for fifty times.
- 2026-09-17 — **Absolute episode numbering on sequels** (FR-A4, M16 batch 3;
  §5.1a, §6, §10). Built as an *offset read off the catalogue*, never an
  inference from the release in front of it: `nyaa.absolute_offset` sums the
  episode counts of the entry's `PREQUEL` chain through cached `anime` rows and
  answers `None` — declining the whole feature for that entry — at the first
  thing it cannot be sure of (an uncached prequel, a null count, a prequel that
  has not finished airing, two countable prequels at one hop, a loop, more than
  ten hops, a format it cannot classify). Films and OVAs in the chain are skipped rather than counted, since
  no group counts *Jujutsu Kaisen 0*, and the walk stops at one rather than
  reaching past it. With an offset the search asks two more forms (`Jujutsu
  Kaisen - 25`, `Jujutsu Kaisen 25`, behind the romaji short forms) and accepts
  a release numbered `N + offset` **only** when it names no season, and never
  when a season-marked release for the same episode came back in the same
  search — an explicit answer beats an inferred one, which is a rule about a
  result *set* and therefore lives in `filter_items` rather than `acceptable`.
  Three shapes were rejected. Resolving the offset inside `acceptable` from the
  numbers alone ("25 > 23 episodes, so subtract"): that is the guess the
  2026-09-14 entry refused, and it turns a missing file into a wrong one.
  Reusing `matcher.offset_candidates`: it is the *ingest* side, one hop, over a
  candidate pool, scored with a penalty — a different question with different
  inputs, and coupling them would make each one's fix the other's regression.
  And giving `nyaa` a database session for the walk: the resolver is injected
  instead (`jobs._prequel_offset` supplies the SQLAlchemy one), which keeps
  every function in that module a pure function of an `anime` row and a release
  name — the property the offline query corpus is built on.
- 2026-09-17 — **Hero art follows the hero's pool, not a season tag** (FR-C6,
  M16 batch 4; §5.0, §5.8). Both TMDB art paths — the nightly sweep's second
  pass (`_needs_hero_pool_art`) and Watch Now's on-demand
  `enqueue_hero_art` — selected shows tagged with the current or next season,
  while the hero's pool is the *current week's grid*, which since 2026-09-13
  carries in every `RELEASING` show with a weekly format and an air time within
  seven days whatever season it is tagged with. Every long-runner the hero
  could offer was therefore unreachable by both passes for ever. Found on
  production: One Piece (AniList 21, `RELEASING`, `FALL 1999`, mapped to TMDB
  37854) on a slide with the blurred-poster wash, `backdrop_url` null, and not
  one `tmdb_enrich` job in the queue's history. Fixed with **one** predicate,
  `tmdb/jobs.py::hero_pool_members` = `(current OR next season) OR
  on_air_this_week`, the second clause extracted out of `catalog/schedule.py`
  and composed rather than restated — a second copy of the air-time rule would
  be a rule that could drift, which is the bug this is. The existing `_mapped`,
  `_missing_key_art`/`_missing_hero_art` and `tmdb_configured` gates are
  unchanged, so nothing new can queue a job whose only outcome is a logged
  skip, and the caps (`SWEEP_LIMIT` 300, `HERO_ART_LIMIT` 12) are unchanged
  too: both queries order by popularity, so the backfill reaches the
  long-runners on the first sweep and the first page load with no migration and
  no one-off script. `sweep_candidates` now returns a `SweepCandidate`
  named tuple whose `carried_in` says the row is in the sweep for being on air
  rather than for its season tag, counted on the sweep's own INFO line so the
  arrival (and then the disappearance) of the long-runners is visible in the
  logs. Two shapes were rejected: widening `_in_current_seasons` to "any season
  whose shows might still be airing", which is the guess the carried-in rule
  exists to avoid; and driving the art passes off `GET /api/schedule`'s
  response, which would make a background job depend on a route and on a
  caller's timezone.
- 2026-09-17 — **Three player and shelf corrections** (§5.4a, spec
  FR-W1/FR-S1/FR-W3, owner, M16 batch 4; all three from the owner's own use).
  (1) **Continue watching stops offering finished episodes.**
  `playback/progress.continue_watching` gained a second end bound beside the
  fraction one and both got tighter: `position < duration ×
  COMPLETION_FRACTION` **and** `position <= duration − CONTINUE_TAIL_S`
  (180 s), replacing `least(95 %, duration − 60 s)`. The old pair could offer
  an episode Arc had already written down as watched — 94 % of a 24-minute
  episode is past the completion mark — which is the shelf arguing with the
  MAL push about the same row. Two comparisons rather than one `least` because
  the two rules have different edges (FR-S4 is `>=`, "less than three minutes
  left" is not). `CONTINUE_END_MARGIN_S` is gone: every value it excluded the
  new pair excludes. The hand-over to Ready to watch needed no code — a
  completion row and the FR-S4 advance are exactly that shelf's two exclusion
  clauses read from the other side — and is now asserted as one test.
  (2) **The player autoplays**, two attempts and no loop, with a muted retry
  and a "Tap to unmute" pill; `?paused=1` was deliberately not added, since
  nothing in the app opens the player without wanting it to play. The
  measurable side effect is that a session's first progress report is now the
  resume position instead of the first pause.
  (3) **The mark-watched control draws the verb, not the state**: ✓ "Mark
  watched" → ✕ "Mark unwatched", keeping the Show page's fill/outline pair,
  and keeping the ✓ for the one state that is not a button (`watched_source ==
  'progress'`). No server change in (2) or (3); no migration in any of them.
- 2026-09-18 — **Demo account and "How Arc works"** (spec FR-D5, owner, M16).
  One column (`users.is_demo`, revision `b63c05a9f1d2`, NOT NULL DEFAULT false,
  no backfill), one field on `UserOut`, one optional field on the admin
  `UserPatch`, one page and one strip. The column is the *only* new state: no
  table, no setting, no env var, and nothing in `arc/services` reads it, which
  is what keeps a demo flag from becoming a second kind of account. It is
  unguarded on the PATCH where `is_active` and `role` are not, because both of
  those guards exist to stop an admin locking Arc's last admin out and this
  flag takes nothing away from anybody.
  The nav entry is gated and the route is not (see §3): the entry answers "is
  this the account the professor uses", the route answers "may this session
  read a page of prose", and those are different questions. Content comes from
  spec.md and architecture.md rather than from memory, and the configurable
  numbers are described rather than quoted — "the next few episodes", not
  "two", because an admin can change N and a page that contradicts the setting
  is worse than a vaguer one.
  `arc.cli` grew `--status`/`--progress`/`--demo` on `demo-list` and a new
  `recs` command (§8). Both are wrappers: `demo-list` still goes through
  `set_list_entry` — which is what recomputes wants, stamps FR-A9's
  `activated_at` and decides about MAL — and `recs` through the same
  `run_recommendations` the router calls, with `model_for` (the one-off
  contextmanager built for scripts) rather than the worker's shared chain.
  Nothing in the seeding path can write to MyAnimeList: the demo account has no
  link, `is_linked` is false, and a test asserts the empty `mal_write_log`
  rather than trusting it.
- 2026-09-18 — **`_pick_audio` has four rules, not two** (spec FR-P2, owner,
  M16). `media/plan.py::_pick_audio` was "the configured language, else the
  first audio stream"; it is now the configured language, else any stream that
  is not English (`language_matches(…, ENGLISH)`, the container's `disposition
  .default` preferred), else the default stream, else the first. Untagged
  tracks fall through `normalise_language` to `None`, so they match no
  preference and are therefore "not English" — which is what rule 2 wants on
  an anime release. `NOTE_NO_AUDIO_LANGUAGE` changed shape from "used {chosen}
  instead" to "no ja audio track; {took}", where the tail names both the
  language and the rule ("took the ko track (the container's default)", "took
  an untagged track", "took the first track, en"): the note is surfaced as
  `rendition.notes` and is the only thing that explains a wrong-sounding
  episode without re-probing the source. Pure change, no migration, nothing
  new in the ffmpeg argument list — `-map 0:a:<type_index>` is built from the
  chosen stream exactly as before. `Stream.default` already carried the
  disposition (M7), so no parsing changed either.
- 2026-09-18 — **Watch Now's own failures** (FR-W6, §5.4b, M16). The banner is
  a fifth field on `GET /api/home` rather than a route of its own, because the
  live-update path (§5.9) already invalidates that query on every episode state
  change: a second endpoint would have needed its own invalidation to say the
  same thing at the same moment, and the two queries behind it are small. The
  rule lives in `arc/services/catalog/failures.py` beside `progress.py` —
  another pure question about the same page — and the whole of it is reads: a
  live want on an episode that is `failed`/`unavailable`, the caller's failed
  `mal_write_log` rows, and the transcode job of whatever came back `failed`,
  the third only where there is something to explain (so the home page's
  "jobs is read twice" test still holds). No migration, and **dismissal never
  reaches the server**: one entry per dismissed failure in that browser's
  `localStorage`, pruned on mount against what the server still reports, which
  is bounded precisely because the key carries the moment the failure happened
  and the pruning throws away the keys of failures that are over. The
  alternative — a `dismissed_at` column — would have been a second source of
  truth about a row the episode already describes, and would have made one
  reader's attention a property of the failure itself.
- 2026-09-18 — **Per-show override editor** (FR-A3, FR-D2, M16, owner
  2026-09-18). Two routes and one field, no schema change and no migration:
  `PUT`/`DELETE /api/settings/overrides/{anime_id}` over
  `settings.write_override`/`delete_override`, and an admin-only `override` on
  `GET /api/anime/{id}`. The read went **on the show payload** rather than into
  a `GET` of its own so the show page's query count is unchanged — the editor
  is on a page that was already fetching the show, and a second endpoint would
  have been a second round trip and a second thing to keep in step. The
  writers reuse `validate`'s own two field validators, so what an override may
  say and what a global key may say cannot drift; `OverrideOut` moved to
  `arc/api/schemas.py` because two routers now answer with it. An override
  naming neither field is a deletion (the empty row would be a lie in the admin
  table), `DELETE` is idempotent and does not require the show to exist, and
  neither route enqueues anything — rule changes have always applied to the
  next search. Client: `useSaveOverride`/`useRemoveOverride` plus
  `parseGroups`/`overrideSummary` in `lib/admin.ts` (imported by the show page,
  the first non-admin page to use that module, because the editor is on both
  screens), the chip and inline form in `pages/Show.tsx`, and Edit/Remove per
  row in `components/admin/RulesTab.tsx`.
- 2026-09-18 — **Nyaa is searched by group for a finished show** (FR-A4, §6,
  M16, owner 2026-09-18: *"the helper will compare sources to find the most
  optimal"*). Arc saw only the newest 75 matches of each query form. That is
  the whole answer for an airing show and the wrong answer for a finished one:
  *Kimetsu no Yaiba* episode 10 came back as seven forms, 91 merged results and
  **no season-one single at all**, because everything the franchise has
  uploaded since 2019 sits in front of them. The first attempt asked for pages
  2 and 3 — and **the RSS endpoint ignores `p=`** (and `s=`/`o=`): the three
  pages are byte-identical, so that was 17 requests for the same 91 results,
  and only the HTML listing paginates. Since Nyaa ANDs every word of a query
  the reachable answer is a *narrower* question, so `nyaa.group_queries` asks
  the top three title forms again with a group's name on the end —
  `preferred_groups` then `DEEP_SEARCH_GROUPS`, form-major, de-duplicated
  case-insensitively — for a `FINISHED` entry only (`deep_search`), only while
  the pool holds fewer than `ENOUGH_CANDIDATES` (3), and under `MAX_REQUESTS`
  (20) counted across both kinds of form. Four things were deliberately *not*
  done: the filter was not touched (all 91 rejections were correct, and
  loosening it is how the wrong season lands), the airing path was not touched
  (its release is inside the newest 75), the narrowing was not given its own
  cap inside `MAX_QUERIES` (that cap is about spellings of the title), and the
  narrowed forms are not counted in `Search.forms` (the episode row's number
  has meant "ways of writing the title" since M6). The three built-in groups
  are the reviewable part: they are a claim about who uploads anime — it was
  HorribleSubs until 2020, SubsPlease after it, Erai-raws throughout — and they
  sit behind whatever an admin has preferred. The cost is the slot: one
  `search_release` can now hold a worker slot for some 40 s, which the queue
  tolerates because nothing puts a timeout on a handler and
  `WORKER_STALE_AFTER` bounds silence rather than work. `Search.requests` is
  the diagnostic, logged beside `forms` and `results`; it is **not** a column,
  because the two that are on the episode row are the two the show page renders.
- 2026-09-18 — **A capped job type is not claimed while its cap is full**
  (§2 "Per-process caps", §5.3a). Production runs `WORKER_CONCURRENCY=2` with
  an effective `MAX_TRANSCODES=1`; after a deploy the two lowest priorities in
  the queue were both transcodes, both were claimed, one encoded and the other
  sat in the second worker slot for 25 minutes at 0 %, parked on the media
  semaphore and heartbeating exactly as designed — so `compute_wants`,
  `mal_push`, `poll_qbit` and `search_release` all waited out an encode, and
  an episode the owner had just finished was not wanted for half an hour. The
  rule is therefore: `run_worker_loop` counts the jobs of each capped type it
  is running and excludes those types from the claim while the count is at the
  cap (`claim_statement(exclude_types=…)`, one `NOT IN`), which gives the free
  slot to the best *other* job and leaves the transcode pending in its own
  priority order. Scheduling is fixed in the loop and safety stays in the
  semaphore, deliberately: the semaphore is the only thing that can still see
  a second worker process on the host or a cap lowered mid-claim.
- 2026-09-18 — **The batch data model and the qBittorrent calls it needs**
  (§4, §6, FR-A4's amendment and FR-A11, owner 2026-09-18; the behaviour
  follows in later tasks). `torrents.episode_id` is **nullable** and null
  exactly when the new `kind` column says `batch`, tied together by
  `ck_torrents_kind_episode`, with `save_path`, `total_size` and
  `wanted_bytes` beside it and a new `torrent_files` table (index, path, size,
  episode, wanted, priority, progress, completed_at) carrying the per-file
  claims — `UNIQUE (torrent_id, file_index)`, a partial index on `episode_id`
  where it is set and a partial **unique** index on `episode_id WHERE wanted`,
  because "an episode has at most one live claim anywhere" is written by three
  modules and the database is the only place all three can agree. The null is
  the design rather than a convenience: every query keyed on `episode_id` —
  the reconciler's cancel, `qbit_cancel`, `reject_download`, retention's
  `torrent_hashes`, `poll_qbit`'s join — then skips a batch by default, and
  each of them would otherwise delete a torrent several episodes share with
  its files. No backfill: every existing row is a single, and "no
  `torrent_files` rows" keeps meaning "the whole payload is one episode's". On
  the client, a batch is added as **the `.torrent` file itself, stopped**
  (`QbitClient.add_file`, multipart, both `stopped` and `paused` because 5.x
  reads the first and 4.x the second) rather than as a magnet, because
  `torrents/filePrio` is refused while the client has no metadata: the magnet
  route has a window in which unwanted bytes arrive and the file route has
  none, which is the whole of the byte guarantee. `files()`, `file_priority()`
  and `start()` (404 → `torrents/resume`) are the rest of that sequence, and
  `batch_save_path_for` files a batch under `downloads/batch/<hash>` precisely
  so that every id-from-path inference fails closed for it.
- 2026-09-18 — **Nyaa can offer a batch, and only where there is no single**
  (§6 Nyaa row, §10, FR-A4's amendment and FR-A11; the add sequence follows in
  a later task). `acceptable(…, batches=False)` — the default is the decision:
  every caller, the whole query corpus and every current rejection are
  byte-for-byte unchanged, and a batch becomes a candidate only where a caller
  asks for one. `search_for_episode` asks in exactly one place, after the
  title forms and the group-narrowed ones: `not ranked` (no acceptable single
  at all, stricter than the narrowing's "fewer than three" — a single, however
  poorly seeded, is the episode), `deep_search(anime)` (`FINISHED` only, so an
  airing show and a null status are untouched) and not `is_single`. It costs
  **up to three more requests** (`batch_queries`), and the first version of it
  claiming otherwise is the correction of the same day: "the packs were in the
  pool all along" held for *Kimetsu no Yaiba* episode 10 because `10` is a
  token of `1080p`, and for nothing else — every query form carries the
  episode number, no batch release name carries one, and Nyaa ANDs the words
  of a query, so *One Week Friends* episode 3 returned 16 results and 0
  batches, *Chivalry of a Failed Knight* 13 and 0, *Dagashi Kashi 2* 10 and 0.
  So the pack is asked for by the shape its name has: the season-stripped
  title bare, that title with `BATCH`, and the english title with `BATCH` when
  it says something new — deduplicated against the forms already asked,
  counted in `requests` and never in `forms`, and inside `MAX_REQUESTS` like
  everything else — with the last three of the twenty **reserved** for them,
  the group narrowing stopping at `MAX_REQUESTS - MAX_BATCH_QUERIES` for any
  entry that could still ask for a pack (a film keeps the plain ceiling, an
  airing show never narrows). The narrowing still goes first, because it is
  looking for a single and a single beats every pack; it just no longer eats
  the whole budget on the shows that have none.
  `Ranked.sort_key` gains one term and gains it for
  batches only — `-covered_wanted`, directly behind the dub — so of two packs
  holding the episode the one that also holds the others somebody is waiting
  for wins, and a single's five-tuple is untouched (asserted, not assumed).
  `covered_wanted` floors at one for every batch rather than counting from
  zero, so an empty `wanted_numbers` is neutral instead of promoting the packs
  whose coverage is unknown. And `NyaaClient._fetch` now returns the
  `httpx.Response` so that `torrent_file()` can read `.content` where `search`
  reads `.text`: one paced, never-cached request, refused unless the URL is on
  nyaa's own host and the body is a bencoded dict under 1 MiB — a `<link>` is
  a string out of somebody else's XML, and a request Arc makes because a feed
  told it to is a request to an arbitrary address otherwise.
- 2026-09-18 — **A batch is taken, and only its wanted files are fetched**
  (§4 `settings`, §5.1a, FR-A4's amendment and FR-A11). The pieces the two
  entries above landed are now wired into `search_release`, and the new module
  is `arc/services/acquisition/batch.py`, kept together because three other
  modules will read it: `plan_files` (pure: the file→episode map, the kind and
  extension rules, the season agreement, the absolute offset, the title floor
  for a file that names one, and **exactly one file for the searched episode or
  the plan is refused**), `plan_offset` and `targets` (pure), `verify_selection`
  (pure: the read-back gate), `claim_existing` (attach before Nyaa is asked),
  `reserve_batch` / `record_files` (the `torrents` row, then the
  `torrent_files` rows) and `mark_unreadable` (the tombstone). The call sequence
  lives in `jobs._take_batch`, because the handler is what holds the client.
  Four decisions worth the words.
  **The offset passed to `plan_files` is the candidate's, not the entry's.** A
  pack whose *name* said `25 ~ 47` is numbered absolutely and its files are read
  that way; a pack accepted per-season is read per-season. The entry-wide offset
  would read season two's own episode 25 as episode 1, which is the one mistake
  this function must not make.
  **Which episodes a pack is taken for is bounded by its own name**
  (`batch.targets`). The searched episode always, plus the other live wants
  inside the span the release claims — so a half-season pack is not refused for
  failing to hold an episode it never claimed, while a pack that named no range
  is asked for every want and refused if it cannot produce them (its coverage
  was never claimed, so its file list is the only answer).
  **A refusal deletes; an exception does not.** Too many files, a plan that
  could not be read and a read-back that disagreed all delete the torrent —
  still stopped, holding nothing — and try the next candidate. A qBittorrent
  error is left to propagate: the runner retries the whole search, `add_file` is
  idempotent for a torrent the client already holds, and a cleanup path that
  needs the same unreachable client to work is worse than the stopped torrent it
  would tidy.
  **`wanted → downloading` stayed out of the state machine.** A batch is the
  one place an episode that never went looking is about to have bytes arriving,
  and `batch.start_downloading` takes the two existing edges in order rather
  than adding a third that only this path would use.
  `settings.batch_fallback` (bool, default true, FR-D2, seeded by
  `d81f4b6ca3e7` the way the three booleans before it were) is the kill switch,
  read in exactly one branch. `qbit_reselect` has its name, its priority (60,
  beside `qbit_cancel`'s) and its per-torrent dedupe key; the handler, the
  per-file completion in `poll_qbit` and the keep/stop/delete disposition were
  the next task's and are the last entry below.
- 2026-09-18 — **The batch pick, after review** (§5.1a, §6, FR-A4, FR-A11,
  FR-D2). Nine corrections to the entry above, and the two structural ones are
  worth the space.
  **Reserve before selecting.** `batch.reserve_batch` inserts the `torrents`
  row and flushes **between** the add and the first `filePrio`, and
  `record_files` writes the sizes and the per-file rows after the start. Two
  searches for two episodes of one finished show both get past "a hash with a
  row was already tried", because neither has committed, and the window in
  which the other commits is a paced Nyaa request wide; with the rows written
  last, the loser ran `filePrio 0` over **every** index of a torrent the winner
  had already selected files in and *started*, and only discovered it had lost
  at the end. Now its insert raises `BatchTaken` before it has touched the
  client's selection at all, the job retries, and `claim_existing` attaches it
  to the winner's pack. It is also the single path's own order
  (`jobs._record_torrent` inserts before it adds the magnet).
  **A file list that cannot be fully parsed is an error.** `QbitClient.files`
  used to drop a row with no usable name; that index would then never be named
  in the `filePrio 0` that turns every file off — a freshly added torrent has
  everything selected — and would be absent from both listings the read-back
  compares, so it would download unseen and unrecorded. It now raises, and a
  pack Arc cannot enumerate is never started.
  Then: `torrents/stop` after the add, because `add_file` reports success for a
  torrent the client already holds *in any run state*; the **hash** must be
  confirmed and not just the success, since everything downstream is keyed on a
  string from a feed; an empty listing is a refused candidate rather than a
  raise; `torrent_file` re-checks the **answering** URL (redirects are followed)
  and refuses an oversize `Content-Length` before the body; a free rider the
  pack does not hold is **dropped** rather than refusing the pack, which is what
  FR-A4's "where *the* wanted episode's file cannot be identified" always said;
  `claim_existing` skips `missing` as well as `DECIDED_STATES`; only `wanted`
  episodes ride along, because a `searching` one has its own job on the other
  slot and could end up with a single *and* a batch claim; `covered_wanted` is
  counted over that same attachable set rather than every live want; and a pack
  that named **no** range is read with the *entry's* absolute offset (a
  complete-series rip of an absolutely numbered sequel is exactly that shape)
  while a pack that named one keeps the candidate's.
  Two of these are visible to a user. A pack Arc could not read is **remembered**
  as `qbit_state = 'unreadable'` with no `torrent_files` rows — the pick already
  skips any hash with a row — so the fortnight's retries stop re-fetching it,
  and an episode whose candidates were all merely *skipped* keeps FR-A6's
  ordinary reason rather than claiming Arc read something. And `batch_fallback`
  gates the **attach** as well as the pick: enabling another file in a pack Arc
  already holds is still fetching more, which is what an admin turning it off
  means; a pack already downloading finishes the episodes it holds claims for.
- 2026-09-18 — **The batch poll, and `qbit_reselect`** (§5.1a, §6, FR-A4,
  FR-A11, M16). The other half of the pack's life, and one idea decides all of
  it: **an episode is complete when its own file is.** `poll_qbit` keeps its
  original query for singles (`WHERE episode_id IS NOT NULL` — the inner join
  already said it) and adds a second loop over the batch rows off the same one
  `torrents/info` answer, where per-file progress comes from `torrents/files`
  and each wanted file that crosses `COMPLETE_PROGRESS` takes the ordinary
  hand-off for *its* episode. The path is the row's, never `largest_video`:
  inside a season pack the biggest video file is another episode, and handing it
  over with this episode's `expected` prior is the one mistake this loop had to
  not make. Three things fall out of the same idea. A pack is complete when
  every file **Arc asked for** is, at which point it is stopped (whatever
  `QBIT_SEEDING` says — there is nothing left to fetch) and **kept**, because
  the next episode of that show attaches to it for zero Nyaa requests; a
  *settled* pack makes no `torrents/files` call at all, so a shelf of finished
  packs costs nothing per minute; and the hand-off is retried off the row's
  `completed_at` rather than the client's listing, so a file that lands a moment
  after the torrent finishes is not stranded at `downloaded`.
  The two failures are the single's, applied to the rows. A stall (`stall_reason`
  **unchanged** — the pack was started only after its selection was written, so
  it never sits in `metaDL`) and a pack gone from the client both un-want the
  **wanted and not yet complete** rows and take their episodes to `unavailable`,
  leaving a file already handed off alone. The un-want is load-bearing rather
  than tidy: an episode may hold one live claim anywhere
  (`ux_torrent_files_one_wanted_per_episode`), so a row left wanted against a
  dead torrent would refuse that episode its next pack. **And the stall's delete
  stops at what the library is using** (owner): a pack holding any row with
  `completed_at` is *stopped* and kept rather than deleted with its files, since
  one of its episodes can be `ready` and playing while another's swarm dies and
  `deleteFiles=true` would leave a `media_files` row pointing at nothing —
  retention owns those bytes per episode (FR-T1). Only a pack that has handed
  nothing over is deleted, which is the ordinary case and the only one the
  single path's argument ever covered. `stalled` batch rows stay in the poll's
  query for the reason singles do — a request that did not land is retried, and
  the retry re-decides stop-or-delete the same way — and a file whose selection
  in the client disagrees with its row, **either way round**, is logged at
  `WARNING` and the pack is handed back to `qbit_reselect`
  (2026-09-18; this supersedes "a file switched off in the Web UI is left
  off").
  `qbit_reselect` is the only writer of a pack's selection after the pick, and
  **its instruction is the rows** — the payload is a torrent id and nothing
  else, which is what makes it idempotent and its per-torrent dedupe key right.
  It refuses to write anything unless the client's listing still matches those
  rows (`batch.listing_mismatch`: same count, same name at each index; a
  disagreement is an `ERROR` and a no-op, since `filePrio` takes an index and a
  1 written against a moved listing fetches a file nobody asked for), writes
  0 before 1, and then applies one decision function so that four callers cannot
  disagree: `batch.disposition()` is KEEP while anything is wanted, STOP when
  nothing is but a file maps to an episode of a show somebody still has
  `watching`, `planned` or `on_hold` — the case that makes a pack an asset — and
  DELETE with files, row and all when every such entry is completed, dropped or
  gone, or no file maps to an episode at all. Deleted rather than remembered:
  there is nothing *wrong* with such a pack, so barring it from a future pick
  would be `qbit_cancel`'s own mistake. `batch.LIVE_STATUSES` is spelled out
  rather than imported from the reconciler, because the reconciler will import
  `batch` (T6) and this is not a rule worth an import cycle — and it is
  deliberately **wider** than `wants.WANTING_STATUSES` by one status (owner):
  `on_hold` means "fetch no more of this", which is the reconciler's question,
  and not "this can never be wanted again", which is this one's. A paused viewer
  comes back, and a stopped pack at priority 0 is on the disk only as the files
  it already fetched, which retention measures per episode.
- 2026-09-18 — **Cancel, reject and retention for a batch-backed episode**
  (§5.1a, §5.7, FR-A11, FR-T1, FR-T3, M16). Four callers, one sentence: none of
  them may do what the single path does, because `qbit_cancel` and the retention
  sweep both delete a hash **with its files** and a pack's files belong to
  several episodes. So each of them gives back one `torrent_files` row and
  queues `qbit_reselect`, which is where the pack's own fate is decided.
  `wants.cancel_if_unwanted` takes a new branch **before** its existing two
  writes and never marks a batch `cancelled`; `qbit_cancel` needed no change at
  all (it selects on `episode_id` *and* `cancelled`, and a batch row matches
  neither, so the job queued beside the cancel finds nothing and says so);
  `samples.cancel_sample` inherited the whole of it through the two helpers it
  already called. `reject.reject_download` resolves a pack member by the layout
  that `episode_id_of` deliberately fails to read — `downloads/batch/<hash>/…`
  — and is the **one** caller that clears `episode_id` on the row as well as
  un-wanting it, because the alternative is FR-A6's fortnight of retries being
  served the same wrong file every day; cancel and retention keep it, which is
  what makes a want given back free to change your mind about. Retention needed
  only `Targets.torrent_file_ids` and one step before unlinking: the file was
  already a loose file charged at its own size, and the pack was already
  unreachable by hash, both of them falling out of the nullable `episode_id`
  rather than being coded for. **The helpers live in `acquisition/claims.py`,
  not in `batch`** — the note above predicted the reconciler would import
  `batch`, and it cannot: `batch` reaches `nyaa` and `library.parser`, and the
  library package's `__init__` reaches the catalogue, so `wants` (which the
  catalogue imports) closes a circle on the second module imported. Three
  functions that touch only the models and the queue, shared by the reconciler,
  the review's reject and the retention deleter, are the fix, and they are the
  same shape as `acquisition/names.py` and for the same reason.
- 2026-09-18 — **The batch prior, the episode row and the admin surface**
  (§5.2a, §5b, §5.7, spec FR-A7, FR-A11, M16). The library and API half of the
  batch exception, and both of them turned out to be one lookup each rather
  than a mechanism. **The prior**: `library/jobs._expected_episode` is where a
  *suggestion* asked from the review page days later gets "Arc downloaded this
  believing it to be X" — no payload could carry it — and it derived that from
  the save path. A pack's path deliberately yields nothing (`downloads/batch/
  <info hash>/` is named for the torrent so that no id can be read out of it),
  so the claim is read from the `torrent_files` row instead, through
  `reject.batch_file_of` beside W5's `batch_member_of`: **one** implementation
  of "which row is this file", shared by the reject path and this one, because
  two would eventually disagree about a pack somebody moved. It is the
  **existing** `expected` prior at its existing weight, `matcher.py` is not
  touched, and a member whose own filename says another show still goes to
  review — plan D4, and the test that fails the day somebody turns a row into a
  link. **The episode row**: `episode_extras.torrents_for` now answers with an
  `EpisodeRelease` (the `torrents` row, the progress, `batch`) rather than the
  row alone, resolving a batch-backed episode through the `torrent_files` row
  that is still `wanted` — one more query for the whole page, never one per
  episode, and a claim given back stops answering at once, leaving the
  episode's own `torrents` row, if it ever had one, to answer for it. Resolving
  it *there*
  rather than in the schema is what keeps the show page, the home shelves and
  the player from having three answers to "how far has this episode got": the
  same helper feeds all three, which is the reason `episode_extras` exists.
  **The admin surface**: `kind` and `wanted_bytes` on the qBittorrent status,
  and `total_size` on no API at all; `torrent_files` per retention-preview row
  for the Storage tab's one added line. `torrents/info`'s `size` needed no
  adjustment — it has always meant the selected files — which is the last of
  FR-A11's "the size Arc reserves or reports for a batch is the sum of its
  wanted files" falling out of the design rather than being enforced.
- 2026-09-18 — **CI on GitHub Actions** (`.github/workflows/ci.yml`, §10):
  three parallel jobs — server (pytest on a `postgres:18` service container),
  client (Vitest), lint (`make lint`'s six commands, one step each) — on push
  to `main` and on every pull request. No secrets and no ffmpeg on the runner:
  the `slow` and `live` marks are both deselected, and everything else is
  mocked. Coverage is reported by the tools already in the toolchain
  (`pytest-cov`, `@vitest/coverage-v8`, both dev-only), summarised into the
  run summary by a few lines of `python3` rather than a third-party action,
  and uploaded as artifacts. Chosen over a single job so a red run says which
  half of the repo broke, and over adding ffmpeg to the runner because the one
  test that needs it is the one test the `slow` mark was created for.
- 2026-09-18 — **A second site behind Arc's Caddy.** The owner's other course
  project, The Tribunal, moves onto this host as its own container
  (`/opt/tribunal`, its own compose file) at `tribunal.atomworks.dev`.
  Arc's part is deliberately small: `deploy/Caddyfile` gains one site block
  for `{$TRIBUNAL_HOST}` (defaulting to `tribunal.localhost`, so a host or a
  dev run without a Tribunal parses and serves Arc unchanged) proxying to
  `tribunal:8888`, and the `caddy` service joins an external Docker network
  named `atomworks` (`docker network create atomworks`, once) that the
  Tribunal container also joins. Nothing else in Arc knows the Tribunal
  exists; the two projects share a TLS terminator and nothing more.
- 2026-09-18 — **Performance review** (M16's last item; no change). Cache
  headers on the media routes were already right (segments immutable for a
  year with an ETag, playlists revalidate — §5.4a). `EXPLAIN ANALYZE` on
  production: the job claim and the per-show episode lookups are index
  scans; the only sequential scan is episodes filtered by state alone
  (~30k rows, 578 buffers), which the callers reach through an indexed join
  in practice. No index added; the threshold to revisit is noted in the
  roadmap.
- 2026-09-18 — **Docs sweep** (M16's last item). Statements about the code
  reconciled with the code; no component boundary, integration or decision
  changed. In this file: §1's LLM row said "Anthropic API, `claude-opus-5`"
  where the shipped default is the Gemini-first provider chain of §5.6, and its
  lint row tracked the TypeScript 7 bump against M16, which dropped it on
  2026-09-18. §3's repository layout claimed a generated `client/src/api`
  (there is none — the typed layer is hand-written in `lib/`), listed the API
  routers and the client pages as they stood before M14–M16, and named four
  Makefile targets out of fifteen; it now also lists `docker-compose.host.yml`,
  the backup scripts, `scripts/capture_*.py` and the CI workflow. §5.1 and
  §5.2 called `ingest_file` a job — it is a function the poll and the scan
  call. §5b's refresh route named a job type (`anilist_refresh`) that does not
  exist; it is `catalog_refresh`. §8 said the api runs 2 uvicorn workers where
  the compose file pins `--workers 1` for the reason §7 gives, sized the
  transcode against the CX33 the host has not been since 2026-09-09, and said
  the share-limit action is *pause* where `apply_policy` writes *stop*. §9 was
  missing five variables `config.py` reads (`ANILIST_URL`,
  `ANILIST_MIN_INTERVAL_MS`, `CATALOG_BREAKER_SECONDS`,
  `INVITE_RATE_LIMIT_PER_IP`, `MAL_API_URL`), gave `MAL_OAUTH_URL` without its
  path, and listed the two `BACKUP_*` values as app settings when
  `deploy/backup.sh` is what reads them.
- 2026-09-19 — Caddy gains a spare site slot (`SITE3_HOST` → `SITE3_UPSTREAM`), wired
  like the Tribunal block: another compose project's container on the shared
  `atomworks` network, reached through this Caddy for TLS. Both variables
  default to loopback names, so a host that sets neither is unchanged.
- 2026-09-20 — `vpn-watchdog` sidecar (profile `vpn`). gluetun rebuilt its
  tunnel after a failed health check on 2026-09-19 21:04 UTC; qBittorrent,
  sharing its network namespace, kept sockets on the old interface and nothing
  downloaded for 19 hours while both containers reported healthy (DHT at zero
  nodes, every tracker failing, magnets stuck fetching metadata). The watchdog
  restarts the client whenever gluetun has logged a completed tunnel setup
  since the client's own start time, and only once gluetun is healthy again.
  It holds the Docker socket and therefore has no network.
- 2026-09-21 — Credentials in URLs are redacted from both logs. The api emits
  access lines despite `--no-access-log` (`setup_logging` re-enables propagation
  on `uvicorn.access`), and an invite token is the path of the link a person
  follows; MyAnimeList's callback carries the OAuth `code` and our `state` in
  its query. `core/logging.py` now filters both out of access lines, and the
  Caddy log filter also covers the invite *page* URL `/invite/<token>`, which it
  had been writing in clear. No such line was present in the retained logs.
- 2026-10-04 — The current schedule is dated (FR-C3, owner). `GET /api/schedule`
  on the current season returns 7–13 `ScheduleDay`s (Monday to today + 6)
  with a local `date`, each holding only shows with an episode airing that
  date (`place_dated`, §5 "Dated current view"), candidates from
  `airing_between`; `ScheduleEntry.starts_on` names an upcoming show's
  premiere, `last_episode` a second episode the same date, and `ended` keeps
  the season's finished shows for Search/Home. Browse views, `place_entries`
  and `on_air_this_week` (hero pool) are unchanged; `watched_marks` is keyed
  by `(anime_id, number)`. The client finds today by date (`todayInTimezone`),
  Home's shelf takes today + 6, and `weekDates`/`currentSeason`/
  `isCurrentSeason` are gone. No schema change.
- 2026-10-04 — Download a ready episode as one MP4 (FR-S7, owner):
  `GET /media/{id}/episode.mp4` is a virtual concatenation of `init.mp4` and
  the playlist's segments — no ffmpeg, no temp file — with its own range,
  `If-Range` and ETag handling over all parts, the segment route's filesystem
  checks on every part, a database-built `Content-Disposition`, and a 403 for
  the demo account. `EpisodeOut.download_url` carries the URL to the show
  page. No new dependency, no schema change, no Caddy change (§5.4a).
- 2026-10-04 — **Installable web app** (M18, owner). The client becomes a
  Home Screen app for iPad and iPhone through `vite-plugin-pwa` (new dev
  dependency, owner-approved) and a generated manifest; the hand-written
  placeholder manifest is gone. The service worker is the app shell only and
  never answers or caches `/api/*` or `/media/*`; navigations are network-first
  (3 s) with the precached shell as the offline fallback, never stored, with
  `navigateFallback` and `directoryIndex` both off; updates install in the
  background and take over on the next launch. Opaque icons, `viewport-fit=cover`
  with safe-area padding in the shell and the Player, 44 px touch targets under
  `pointer-coarse`, and an install hint above Watch Now. No server or Caddyfile
  change. (§1, §3 "Installable web app".)
- 2026-10-04 — **Offline progress outbox and `POST /api/sync`** (M18, FR-S8,
  owner-approved design). Client: `client/src/offline/` (`store.ts` over
  IndexedDB `arc` with a memory fallback, `network.ts`, `outbox.ts`), wired
  in `RequireAuth`, problems shown in Watch Now's failure banner. Server: a
  batch endpoint whose items replay through `record_progress` /
  `unmark_watched`, which gain a `reported_at` keyword (device time for
  `updated_at`/`completed_at`, never moving backwards; online callers pass
  nothing and are unchanged). The MAL rule holds by construction: a replayed
  completion is the user's watch completion on `mark_watched`'s path, an
  un-mark is FR-S4's. No schema change, no new dependency (§5.4c, §5b).
- 2026-10-04 — FR-S7 hardening after review: the download holds the rendition
  directory open and reads every part through that descriptor, part identity
  includes device and inode, the open is shielded from cancellation, the
  playlist read is capped at 1 MiB, and over-long `Range` numbers are a 400.
  `users.is_demo` is no longer presentation-only: it refuses the download
  (owner, 2026-10-04); §4 and §5b say so.
- 2026-10-05 — **FR-S8 review fixes; `watch_progress.unmarked_at`** (owner
  approved the column; revision `4e76a09e547c`, one nullable timestamptz, no
  backfill). `unmark_watched` records it and a replayed completion at or
  before it is `stale`; a lowering un-mark of a list-vouched episode with no
  row now writes a not-completed row to carry it. The exit beacon never
  mints a completion on the device. New `retry` item status for transient
  failures; `sent_at` skew correction and a 30-day clamp; un-marks stale
  against a later list change; the list entry is locked in `_retreat_list`.
  Client: atomic `KeyStore.update`/`deleteIf`, `seq` ordering, attempt
  tracking and a "not yet synced" banner row, `navigator.locks` around a
  flush, "pending sync" on the show page, query invalidation after a flush
  (§4, §5.4c, §5b).
- 2026-10-05 (owner decisions of 2026-10-04) — **In-app offline episodes
  (FR-S9, §5.4d)**, ported from Audiosey: OPFS file per episode written by a
  sync access handle in an ES module worker; the pure chunk downloader with
  §5.4a's restart-from-zero contract (200, ETag, total); a per-user
  `DownloadManager` with a one-at-a-time queue and `hydrate()` at launch;
  blob-URL playback straight on `<video>`; an offline `/play` rebuilt from the
  download with a device-local resume position; a remembered user, pages and
  posters for an offline launch. IndexedDB `arc` → v2 (`downloads`, `player`,
  `payloads`, `covers`, `session`). No new dependency; no server change; the
  service worker's refusal of `/api` and `/media` is unchanged.
- 2026-10-05 — **§5.4d hardened after review.** Terminal worker messages
  after the handle closes; a *releasing* set defers deletes; `fresh` starts
  for unvouched files and a launch sweep of orphans; run ids for stale
  messages; Web Lock per file (`busy` / `elsewhere`); worker error handling;
  `evicted` and `unreadable` states; owner changes pause queued downloads and
  resume auth failures; owner-stamped payloads and per-user covers;
  `forgetSession()` on every session loss; a durable `logout_pending` flag
  sent before `/me` is trusted; 502/503/504 report offline; a blocked
  IndexedDB upgrade is adopted when it succeeds; verify-before-done for a
  shared file; 400 terminal, `Retry-After` on 429, oversized spans never
  read; no resume seek without a finite duration.
- 2026-10-05 (owner) — **No "Save file" link; one offline control on the show
  rows and in the player** (§5.4a, §5.4d). The `<a download>` chip is gone;
  `GET /media/{id}/episode.mp4` and `download_url` stay for the in-app
  downloader. `components/OfflineButton.tsx` replaces the show page's
  `KeepOfflineControl` and joins the player's top bar; `useDownload(id)` added
  to `useDownloads.ts`. A completed download never swaps the player's source;
  removing the copy being played is disabled in the player. Client only, no
  new dependency.
- 2026-10-05 (owner) — **Keep offline downloads the small copy** (§5.4d, M19
  T2, client). `DownloadRecord` gains `variant`, `fullUrl`, `serverProgress`,
  reserved `tripId?` / `confirm?`, a `preparing` state and an `unprepared`
  failure; `url` may be `null` until the server says where the copy is. One
  OPFS file per copy (`episode-<id>.mp4` / `episode-<id>-o.mp4`) so two
  accounts' different copies never share a file or a Web Lock. `start()`
  POSTs `/api/episodes/{id}/offline`, polls `GET` every 20 s while visible
  and on nudges, falls back to `download_url` on 409 `source_gone`,
  `unavailable` or a codec `canPlayType` says no. IndexedDB v3 defaults old
  records to `full`. `download.ts` and the worker are unchanged in behaviour.
  No new dependency.
- 2026-10-05 (owner) — **The small offline copy, server side** (§4, §5.3b,
  §5.4a, §5.7, §5.9, §5b, §9; M19 T1, spec FR-P6/FR-T7). New table
  `offline_copies` (episode_id PK, no path column — `offline/<id>.mp4` from the
  id) in revision `2abfab654407`, which also seeds `offline_idle_days` = 7. New
  job `offline_encode` (`media/offline.py`) on the transcode's own plan, font
  and subtitle extraction, reporter and heartbeat; scale then burn; validated
  (codec, `hvc1`, height, ±2 s duration, faststart) in a staging directory and
  `os.replace`d into place. The claim loop's cap becomes a **group** cap
  `{transcode, offline_encode} → MAX_TRANSCODES` on one semaphore; copies sort
  at 520/600+ behind every transcode. New route `GET|HEAD /media/{id}/offline.mp4`
  (through `_serve`; `_serve` gains `extra` headers for the file's own answers;
  `download.stat_etag` is now the one per-file validator, shared by the route
  and the encode) and `POST|GET /api/episodes/{id}/offline` (`api/offline_copies.py`)
  answering `OfflineOut` (`api/offline_schemas.py`), also on every
  `EpisodeOut.offline` from the `episode_extras` pass. Retention: the copy goes
  with its episode, `allowed_roots` gains `offline_dir`, a source with a
  pending/running `offline_encode` is never deleted, idle ready-episode copies
  go after `offline_idle_days`, and `retained_usage.offline_bytes`. Live
  events gain kind `offline_copy`. Settings `OFFLINE_CODEC/HEIGHT/CRF/PRESET/
  AUDIO_BITRATE`. No new dependency.
- 2026-10-06 — **§5.4d follow-up after the server review** (M19 T2). The
  request's 409 `storage_held` and 429 `copy_queue_full` fall back to the
  full file like 409 `source_gone`. A `small` download failing `gone`
  re-asks the server automatically once per record (`reasked`, cleared on
  `done`). A poll answering `failed` after `preparing` lands in `failed` /
  `unprepared` (tested). Client only.
- 2026-10-06 (owner, review of M19 T1) — **The small copy, hardened** (§5.3b,
  §5.4a, §5.7, §5b). `latest_offline_jobs` reads live jobs only, and a
  queued/preparing row without one reads `failed`; validation measures
  `plan.chosen_duration` (per-stream `duration`/`DURATION` tags) and fails only
  on a shortfall; `CopyRefused` makes deterministic failures end the job
  without retry; new request copies 409 `storage_held` / 429 `copy_queue_full`
  (10 per user via payload `user_id`, 30 per host, trips exempt); the row is
  upserted (`ON CONFLICT DO NOTHING`); `request_copy`, the encode's last step
  and `delete_episode_files` serialise on the episode's row lock, and the
  deletion removes the copy found at delete time; start-up sweep of staging
  dirs and row-less copies; the copy uses the rendition's recorded languages;
  the hourly touch is a Core UPDATE and skips refused ranges; demo gets
  `offline: null`. No automatic re-encode on a settings change. The
  `media_file_id` index (review nit N6) was **not** added: the trips revision
  `811a128415cc` already sits on `2abfab654407`, and that revision is not
  rewritten under it.
- 2026-10-05 (owner) — **Trips, part 1: data and acquisition** (FR-A12, M19
  T3; §4, §5.1, new §5.4e, §5b). Revision `811a128415cc`: `trips` (one active
  per user by a partial unique index), `trip_episodes` (indexed by episode),
  `wants.trip` (NOT NULL DEFAULT false, no rewrite), and the
  `trip_max_episodes`/`trip_copy_days` seeds. Trips are wants: the reconciler
  reads pending rows of active trips, marks the rows nothing else asked for,
  never lets them hold a slot or count as the window's, never drops them for
  FR-T2, and deletes them when the trip stops asking. "Trip-only" is one
  predicate (`trips.rules.needs_rendition`) asked by the linker, the transcode
  sweep, `search_release` (bottomPrio) and the API; no new episode state. The
  source of a trip-only episode is deleted by a `trip_release` job the copy
  hook queues, through retention's deleter with a new `keep_copy=True`, after a
  locked re-check; the reconciler does not search a trip-only episode whose
  copy is ready. Promotion transcodes a `matched` episode a normal want has
  arrived on. Cancel uses the reconciler's own release/cancel helpers and the
  same release job for landed bytes, without the grace. Small calls: a trip
  passes over episodes already on the device and reaches further; detail codes
  rather than sentences; a cancelled trip re-cancelled is 204.
- 2026-10-06 (review of M19 T3) — **Trips: the fix loop.** A trip never
  flags a row a held show already had, and a row the trip brought in is
  shelved (`trip ended`) rather than deleted unless its show is followed and
  admitted; `cancel_trip` writes no want rows (the queued reconciliation ends
  them) and locks the trip `FOR UPDATE` against `_trip_wants`' `FOR SHARE`.
  The release deletes a cancelled trip's `not_wanted` copy whatever dropped
  wants others hold, defers while a transcode is queued or running, and is
  queued by the linker for a file matched after its trip ended (no transcode
  for nobody). The idle-copy rule skips copies a pending trip waits on, and the
  reconciler queues a missing copy for a pending trip episode with a source.
  `EpisodeOut.trip_only` is never true on a `ready` episode; a trip phase is
  `preparing` only while an encode is live. Promotion leaves an
  admin-cancelled transcode alone; an unknown show is 404 before any 409; the
  storage-hold log line is debug.
- 2026-10-06 (owner decision of 2026-10-05; M19 T5) — **Trip packs** (§5.1a,
  FR-A4/FR-A11 amended, FR-A12). A trip-only search on a finished show with
  ≥ `TRIP_BATCH_MIN` (4) trip episodes still wanted passes
  `search_for_episode` a `PackPreference`: the batch forms are asked first,
  packs whose names cover enough are handed to `_take_batch` with a
  file-list coverage gate of `min(4, attachable trip episodes)`, and a pack
  taken ends the search; otherwise the ordinary search runs on the same pool
  inside the same 20-request ceiling. A pack refused for coverage leaves no
  tombstone. Gated by `batch_fallback`; airing shows and non-trip searches
  unchanged.
- 2026-10-06 (M19 T4) — **Trips, part 2: delivery, settle, expiry, serving**
  (§5.4e part 2, §5.4a, §5.7, §5b). Three owner-only routes —
  `POST|DELETE /api/trips/{id}/episodes/{eid}/delivered` and `POST …/again` —
  over `trips.deliver`; `offline_settle` (`trips.settle`) deletes a non-ready
  episode's copy (file + row, nothing else; `retention.delete.delete_copy`)
  once no trip row on it is pending, the latest confirmation is an hour old
  (`TRIP_SETTLE_DELAY`) and no encode is live, deferring by re-enqueueing
  itself; `trip_sweep` (hourly, 190) expires pending rows at `available_at +
  trip_copy_days` or, with no copy, at `deadline_at`, ends trips with nothing
  pending (`finished` if anything was delivered, else `expired`) and settles
  leftover copies. `copies.may_fetch_copy` serves a non-ready copy only to a
  user with a pending/delivered row (others 404); `/play` answers such a user
  `offline_only` with no playlist. `release_episode` keeps a copy confirmed
  under an hour ago. Small calls: "again" clears `delivered_at`/`released_at`
  (the window must not skip an episode the device lacks); a confirmation is
  accepted in any row state; an expired row's settle runs at once; a trip
  with nothing delivered ends `expired`; the trip ends at the next sweep, not
  at the last confirmation; settle ignores `RETENTION_DRY_RUN` like T3's
  release.
- 2026-10-06 (review of M19 T5) — **Trip packs tightened** (§5.1a). Declined
  packs are held stopped for the search's own fallback (`_Held`) instead of
  deleted and re-added; pack contents are memoised per show for trip searches
  (`_PACK_MEMO`, 6 h); the file-list gate applies to rangeless packs only and
  a rangeless pack missing the searched episode leaves no tombstone; a
  preference needs ≥ 2 attachable; trip searches take
  `pg_advisory_xact_lock(trip_pack, anime)` and every pack take re-locks its
  targets `FOR UPDATE SKIP LOCKED` before writing the selection; new job
  `qbit_top_prio` and `QbitClient.top_prio` undo `bottomPrio` once an episode
  stops being trip-only (reconciler's `WantsResult.untripped`) or a trip's
  pack starts serving a streaming episode (`qbit_reselect`).
- 2026-10-06 (review of M19 T4) — **Trips part 2: the fix loop.** A
  confirmation on a `cancelled` row, or an `expired` row of an ended trip,
  only stamps `delivered_at` (no fetch right comes back); the ending and the
  settle's latest confirmation read `delivered_at`, not the state. Delivery
  writes lock trip → row → episode; the sweep locks trips and rows for expiry
  and checks each locked trip's rows separately before ending it. The safety
  net settles every copy of a non-ready, non-preparing episode no trip waits
  on (a deleted user's included). A re-confirmation after a release restarts
  the hour; a confirmation cancels a pending re-make nobody needs. Two
  behaviours are prepared behind flags, off.
- 2026-10-06 (M19 T6) — **Trips on the device** (§5.4d Trips, §5.4e
  cross-reference). `useTripAutoKeep` in `RequireAuth`; trip copies are
  queued from `tripCopyUrl(id)` with no `/offline` request (that route is
  ready-only) and never polled there; confirm on `done`, retried until
  heard; release and a remembered decline on delete; the Downloads group;
  `playlist_url: string | null` and `offline_only` in the player; device
  neighbours; `offline_copy` events refresh the trip; the admin Rules tab
  gains `offline_idle_days`, `trip_max_episodes`, `trip_copy_days`.
- 2026-10-06 (M19 T6 follow-up) — §5.4d Trips: the client reads
  `TripEpisodeOut.url` (no client-built media path any more) and
  `AnimeDetail.trip_limits.max_episodes`; a trip episode turning `ready` is
  an ordinary ready row; Downloads rows stack their buttons on a phone.
- 2026-10-06 (owner; review of M19 T4, part 2) — **The window keeps
  delivered episodes; three switches on; two fields for the client.** The
  reconciler's `window()` loses `skip` (FR-A1): an episode on a device is
  still wanted for streaming among the next N; `released_at` is trip
  bookkeeping only and `DELETE …/delivered` queues no reconciliation.
  `TRIP_TOUCH_ENABLED`, `SETTLE_WAITS_FOR_FETCH` and `FINISH_ON_LAST_CONFIRM`
  default on. `TripEpisodeOut.url` (the copy's `offline_url` while ready and
  available/delivered, else null) and `AnimeDetail.trip_limits.max_episodes`.
- 2026-10-06 (owner incident: the first real trip stalled) — §5.1a trip
  packs: `PackPreference.min_seeders` from the new `trip_pack_min_seeders`
  setting (revision `e4b7c2a91f05`, default 10, 1..500) and
  `nyaa.pack_worth_preferring` (≥ the floor, and the top-ranked single has
  < 3× the pack's seeders); the title forms are asked before the offer when a
  pack survives the floor. A trip pack stalled with nothing handed off puts
  its trip-only episodes straight back to `wanted` (trip priority); its
  `stalled` row bars the hash. §5.2 ingest: `library_scan` skips files under
  a tracked torrent not yet complete (`ingest.in_flight`, from `torrents` /
  `torrent_files`, never from file size or mtime) and prunes pending,
  unlinked rows an earlier pass wrote for them (`ingest.prune_unfinished`;
  also `arc.cli prune-unfinished-media`). Root cause: the scan had no
  knowledge of torrents at all; the settle window was the only thing keeping
  in-flight files out, and a pre-allocated file of a torrent stalled at 0 %
  is never written, so its mtime ages past the window.
- 2026-10-06 (owner incident, follow-up) — §5.1a: `claim_existing` gains
  `trip_min_seeders` (trip-only searches refuse a held pack whose recorded
  seeders are below `trip_pack_min_seeders`, or `stoppedDL`/`pausedDL`), and a
  trip-only search's FR-A11 fallback refuses packs below the floor, retrying
  with `batch.THIN_PACK`.
- 2026-10-06 (owner request) — **Manual release choice** (§5.1a, §4
  `torrents.manual`, §5b, FR-A13). `services/acquisition/manual.py` +
  `api/manual_release.py`; one Alembic revision `f1a6d3c08b52` adds
  `torrents.manual` (nullable-free bool, server default false, no rewrite).
  Listing reuses the automatic search's forms and budget and classifies every
  result with `nyaa.acceptable(…, why=)`; choosing works in the request (the
  owner's 422 for an unidentifiable pack needs the file list) through the
  existing paths — `jobs._add_stopped` + `jobs._take_batch` with the pack
  pre-held, the single add as in `search_release`, the reconciler's
  `cancelled`/`release_files` for what is replaced — inside one transaction a
  refusal rolls back. Links: nyaa.si and the `NYAA_URL` host only; a magnet only
  when the pool holds its hash. `jobs.manual_stall` prefixes a manual
  release's stall reason. Lists are process-local (one API worker).
- 2026-10-06 (owner incident: `Mairimashita! Iruma-kun S2` files in review) —
  §5.2a, §6 Nyaa row: **numbered sequels.** `parser.strip_season(title,
  numbered=True)` reads a bare trailing digit 2–9 as the season, and
  `parser.is_numbered_sequel(relations, format)` (a `PREQUEL` edge, episodic
  format) is the only gate that turns it on — in the matcher
  (`Candidate.has_numbered_reading`; `score()` keeps the better of the literal
  and numbered readings, so it scores as an explicit `Season N` title does) and
  in Nyaa (`numbered_sequel`, `anime_season`, the short/`SxxEyy`/absolute/batch
  forms, `anime_titles` carrying the base, `release_season` for a release that
  writes the numbered title literally). Filenames are untouched; relation-less
  rows keep the literal reading. Acceptance fixture 98 → 102 cases, seeded
  auto-links 89 → 95 of 102, precision 100 %.
- 2026-10-06 (owner incident: VARYG `… S04E11 … (Mairimashita! Iruma-kun 2nd
  Season, …)` fetched for *Mairimashita! Iruma-kun 2*) — §5.2a: **season marks
  that disagree.** `ParsedName.conflicting_seasons` (+ `season_conflict`),
  `SeasonMark.marks`, `parser.season_conflict_reason`; `season` is null on a
  conflict. Nyaa `acceptable`/`_acceptable_batch` reject with "names two
  seasons (4 and 2)", `jobs.match_file` sends the file to review with it, and
  `season_agreement` scores it as its best claimed season for the shortlist;
  a pack member so named maps to no episode (`batch._member_number`).
  Release-name corpus 265 → 269 (`conflicting_seasons` is an optional corpus
  key, asserted `[]` on every line that omits it); query corpus 26 → 27 cases.
- 2026-10-06 — §5.2a: the expected-episode prior is not believed for, and
  `match_file` does not auto-link, a file whose explicit season mark disagrees
  with the downloaded entry's season (`prior_season_mismatch`); review reason
  "file names season N, the download expected season M".
- 2026-10-07 (owner incident) — §5.4d: a write the device refuses
  (`InvalidStateError` & co — a handle closed in the background, or a full
  iPad while `estimate()` reported 4.7 of 32.4 GB used) is re-opened and
  retried once in the worker, then once on a fresh worker; a second stop, or a
  `QuotaExceededError`, pauses the record for space and holds the queue, probed
  by a write on every nudge and trip tick. Workers that report a refused write
  are retired before the next download. The trip card caps its stepper by
  `estimate()` at 110 MB an episode, worded as the browser's estimate.
- 2026-10-08 (owner) — §5.4d **Watched copies leave by themselves**
  (FR-S9 item 9). The signal is `Outbox.announceWatched` (server-accepted
  completions only; any un-mark clears), persisted as `watched` on the
  account's own download record; `removeWatched()` removes through `remove()`
  at `hydrate()`, on the `autoKeep` tick, hourly and after each landed flush,
  skipping `keep`, the episode open in the player (`enterPlayer`) and episodes
  with a queued mark/un-mark. Switch `remove-watched` in IndexedDB `player`.
  No schema or server change, no new dependency.
- 2026-10-08 (owner incident: `Kikansha no Mahou wa Tokubetsu desu - 13`
  fetched by the absolute rule went to review) — §5.2a: `confidence_of` no
  longer counts the best candidate's direct prequel, offered the literal
  reading of the number the best one offsets, as a competing show
  (`prequel_map`, `same_number_in_chain`); a prior whose file carries exactly
  `episode + nyaa.absolute_offset` and names no season is re-scored with the
  season neutralised and marked absolute (`corroborated_prior`,
  `prior_offset`). No schema change, no new dependency. And a best candidate
  whose episode is past a finished show's count (`Scored.beyond_count`) is
  capped below the auto threshold.
- 2026-10-08 (owner) — §5.4d: resume (FR-S2, FR-S9) opens at the **newer** of the server's and
  the device's position, online too — before, an answered `/play` ignored the
  device's position, so offline watching not yet synced resumed from the
  server's older spot. `/play` has no timestamp, so the device keeps
  `srv:<user>:<episode>` (what it last knew the server to hold) and
  `newerResume` decides (§5.4d). Same day (owner decision): `PlayInfo` gains
  `resume_at` (the row's `updated_at`, null with no row) and the rule compares
  timestamps; the `srv:` record is only the fallback for a server without the
  field. No schema change.
- 2026-10-08 (owner, from the iPad) — **Continue watching includes episodes
  the caller's device holds.** "Watched offline … came back online, no watch
  back in the Home Screen": `continue_watching` required `episodes.state =
  ready`, and a trip-only episode is never ready, so a synced position on one
  never surfaced. The query now also accepts a delivered, unreleased
  `trip_episodes` row of the caller's own trip (any trip state);
  `ContinueWatchingEntry.on_device` marks those rows and the card says "On
  this device". No schema change; Ready to watch and Catch up unchanged.
- 2026-10-08 (owner: copies of episodes completed before the build, or on
  another device, never left) — §5.4d **Catching up**: `syncWatched()` asks the
  new read-only `GET /api/progress/completed` (caller's own completion rows,
  ≤ 200 ids) at hydrate, sign-in, every nudge and `autoKeep` tick while online,
  at most every 10 min per account, and marks `watched` a record whose
  `completed_at ≥ created_at` (an older completion is a rewatch download and
  stays). The Show payload was not used: its `watched` also counts list
  progress and carries no time, so it cannot tell a rewatch download from a
  leftover. No schema change, no new dependency.
- 2026-10-13 — M20 T1: pure remux/subtitle helpers landed; no behaviour change yet
  (`copyable`, `remux_args`, `media/subtitles.py`; §5.3c).
- 2026-10-13 — M20 T0: look_ahead_n default 1 (prod row migrated 2 → 1), watched_grace_hours (6) and min_seeders_warn (3) added; behaviour lands in T4/T8/T9. Revision `a7d2e5c9f318` (`seed_m20_settings`, data only, on `f1a6d3c08b52`).
- 2026-10-13 (owner, M20 T8) — **Delete after watching, pins, floor eviction** (§4, §5.7, §5b; spec FR-T1/T4/T5/T6/T8). Retention's grace follows the anchor's kind: `watched_grace_hours` after a watch, G days after a drop or for a never-wanted file. Four holds (pin by anyone, partial watch within D, play within the grace, copy sent within 10 min) keep an episode past its grace and are listed by the preview (`retention_plan().held`). Every anchor's own deadline must pass (a completion cannot cut a drop's G short). Hold (c) is at least 30 minutes; hold (d) lapses 6 h after the deadline. Under the disk floor the hourly sweep evicts least recently watched first (`floor_evictions`; order `max(last_played, last_completed)`, then `last_dropped`, then file age — orchestrator's call after review), ignoring grace and pins, never a live want / encode / copy being sent / pending trip copy / partial watch within 24 h / play within 30 min (re-asked before each delete), one commit each, until floor + 1 GiB; dry run honoured without double counting. The plan is `retention/floor.floor_plan`, shared with the preview's `floor[]`. New table `show_pins` (revision `911eca1dfc62` on `a7d2e5c9f318`), `services/pins.py`, `api/pins.py`; `pinned` on the show payload and `pinned[]` on the disk view. `SERVED_TOUCH_SECONDS` 3600 → 300 so the 10-minute copy hold sees a download in progress. No new dependency.
- 2026-10-13 — M20 T4 (owner): window rules, server side. **Reverses the
  2026-10-06 call** that the window keeps an episode a device holds from a
  trip: `window(…, held, prefetch)` skips device-held episodes (delivered,
  unreleased trip copies ∪ `device_holdings` within 14 days) without sliding
  past them, and reaches `p+N+1` while the user is in `[0.5, 0.9)` of the
  first window episode; `record_progress` queues `compute_wants` on the upward
  50 % crossing (`RETURNING old.position_s, old.duration_s`). Play on demand:
  `wants.demanded_at`, `services/acquisition/demand.py`,
  `POST /api/episodes/{id}/demand` (only what `coverable` allows — window ∪
  prefetch ∪ device-held ∪ own wants, owner Q5), search priority 100, never a
  slot. `device_holdings` + `PUT /api/devices/{device_id}/holdings` (replace,
  UUIDv4, demo 403). `/play` answers `pending` for a wanted, not-ready episode
  and `fetchable` on the neighbour refs. Fixed the §4 `trip_episodes` row and
  the §5.1 trips paragraph, which already described a skip the code did not
  do (C3). Revision `603a536051f9` (`wants_demanded_device_holdings`, on
  `a7d2e5c9f318`). No new dependency.
- 2026-10-13 — M20 T4 review fixes: demanded wants re-checked against
  `plan.covers` every run (a demanded trip row outside it keeps its `trip`
  flag); `lock_wants` advisory lock shared by `compute_wants` and `demand()`
  plus a `planned_at` guard in `_reconcile`; the demand upserts
  (`ON CONFLICT DO UPDATE`); holdings take a (user, device) advisory lock,
  purge the user's expired rows and keep ≤ 10 devices; the halfway prefetch
  is outside the slot cap (occupancy is now per episode); `/play` computes
  `fetchable` only when needed, on real progress, and a demanded want
  outranks the trip branch. `device_holdings` loses the unused `etag` column
  and is indexed `(user_id, reported_at)` (same revision, not yet deployed).
- 2026-10-13 (owner) — M20 T2: **remux replaces burn-in as the default preparation** (reverses the 2026-09-05 burn-in decision; burn-in transcode is the fallback for sources `copyable()` refuses). New job `remux` (`media/remux.py`, own lock key, own cap group `MAX_REMUXES`, 2 attempts), `REMUX_AUDIO_BITRATE`; revision `caf1811e8ee6` (`renditions_kind_prepare_index`, on `a7d2e5c9f318`): `renditions.kind`, `renditions.text_subtitles`, `ix_jobs_transcode_episode` → `ix_jobs_prepare_episode`. Generated master/subtitle playlists and WebVTT segments (§5.4a); first-frame PTS cached in a `remux.json` sidecar written at remux time (not on the row: no extra column, and it travels with the directory). `episode.mp4` refused for a remux with a text track (Q7). Retention's in-flight guard now counts remux and transcode jobs. No new dependency.
- 2026-10-13 — M20 T2 review fixes: a remux steps aside for a running transcode (`stage=deferred`, skipped by `latest_transcode_jobs`) and a transcode defers (`PrepareDeferred`) to a running remux; stale staging is removed only when its job is not running; generated subtitle playlist and segments are `no-cache` + ETag, not immutable; `fallback_reason` travels to the queued transcode (with `force`) and out as `EpisodeOut.prepare_note`; `REMUX_TIMEOUT_SECONDS` (600) replaces the transcode's 3 h timeout for remuxes; FR-P3 states that a remux beside a full encode group needs `WORKER_CONCURRENCY` > `MAX_TRANSCODES`.
- 2026-10-13 — M20 T3: **subtitle switch, start position, live duration rule** (§5.4a, spec FR-S10/FR-S1/FR-S4). `PlayInfo.subtitles` (`SubtitlesOut`, from `text_subtitles`/`subtitle_lang`); client `PlayInfo.live` typed for T6. hls.js gets `startPosition` (resume or 0) and `renderTextTracksNatively`; `subtitleDisplay` is set on the instance because hls.js 1.7 has no config option of that name. New `client/src/player/subtitles.ts` (the two switches and the `localStorage` preference); CC button in the player; `video::cue` styling; `resolveDuration` moves to `ProgressReporter.ts` and takes `live`. No schema change, no new dependency, no `C` shortcut.
- 2026-10-13 (owner, M20 T9) — **Remembered release, fast dead-swarm fallback, seeder warning** (§4 `torrents`, §5.1a, §5.7; spec FR-T3/FR-A6/FR-A7/FR-A16). Retention keeps a single's `torrents` row as `qbit_state = 'evicted'` with the new `evicted_at` (revision `244fbc2111f9` `torrents_evicted_at`, on `911eca1dfc62`) instead of deleting it; decided rows are still deleted, batches unchanged. `QBIT_EVICTED` joins `DECIDED_STATES`, not `DELETE_ON_SIGHT`. `search_release` re-adds the newest evicted single before any Nyaa request (`_remembered`/`_refetch`; 409-safe). `poll_qbit`: a re-fetch (live row with `evicted_at`) whose tracker reports an empty swarm stalls after `REFETCH_DEAD_MINUTES` (15) of `time_active` and queues `search_release` at once at its last search's priority (episode → `wanted`, not `unavailable`); `torrents.seeders` follows the tracker scrape. `few_seeders`/`seeders` on `EpisodeOut` from `min_seeders_warn`; the show row's Pin uses the T8 pin mutation. No new dependency. After review (same day): `remembers()` keeps only finished singles behind a non-failed episode; `_remembered` runs after `claim_existing`; any re-fetch stall searches at once and "nothing fetched" (metaDL, no bytes, dead swarm, `progress <= 0`) is judged at 15 min; `poll_qbit` skips `evicted` rows; `prune_remembered` forgets them after 180 days; `_poll_batch` writes pack seeders; re-add clears `seeders`.
- 2026-10-13 — M20 T5: **device holdings reporting and play on demand, client side** (§5.4, §5.4d; spec FR-S9 item 10, FR-S5 item 2, FR-A14, §5 Home/Show/Player). IndexedDB v4 adds the `meta` store (`deviceId`, `holdings:<user>`). `DownloadManager.reportHoldings()` (5 s debounce, 10 min dedupe, a pending note replayed on the outbox's landed flush and on reconnect, demo skipped) PUTs the complete, unwatched downloads; `lib/playback.ts` gains `demandEpisode`, `demandRefusal`, `PlayInfo.pending`, `EpisodeRef.fetchable`, `pendingLabel`, `WatchState`; the player demands before loading (router state) or on a pending answer, polls `/play` every 3 s, and shows the server's sentence on a 409. Server: `EpisodeOut.fetchable` on the show payload (`coverable`, computed only when a row is not ready and the show can be in the caller's window). No new dependency, no migration.
- 2026-10-13 (owner Q4/Q6/Q13/Q15, M20 T6) — **Progressive remux** (new §5.3d; §2 caps, §5.4a live branch, §5b `/play` and `/demand`, §7 live directory, §9 env; spec FR-P8, FR-A5, FR-A7, FR-L1, FR-L4, FR-S4). New job types `remux_live` (`media/live.py`; priority 5, dedupe per episode, advisory lock `('remux_live', id)`, own cap group `MAX_LIVE_REMUXES`=1, heartbeat 60 s) and `qbit_sequential` (`acquisition/jobs.py`; read-then-toggle + `topPrio`). `QbitClient.add(sequential=)`, `info`, `piece_states`, `properties`, `ensure_sequential`; `FileInfo.piece_range`; `TorrentInfo.seq_dl`/`f_l_piece_prio`. Every streaming single is added sequentially (trip-only unchanged). The front is `contiguous_bytes` over hash-checked pieces; `FrontGatedReader` never reads past it. Pre-match gate `library/prematch.py` (nothing indexed). EVENT playlists re-emitted by the router with a fixed target duration (8 after T7's WebKit check; first written 20) and `EXT-X-START` 0 (owner Q4). Adoption by `remux` (`adopt_live`, `os.replace` into `renditions/<id>`, no second ffmpeg); `sweep_live_leftovers` at worker start and in the hourly sweep; `live/` in retention's `allowed_roots`. Server-side completion guard in `record_progress` (0.9 × `expected_duration` on non-ready episodes). Config `live_dir`, `MAX_LIVE_REMUXES`, `LIVE_IDLE_MINUTES`, `LIVE_HEAD_BYTES`; production sets `WORKER_CONCURRENCY=3` (code default 2). Live state in the job payload — no table, no migration, no new dependency. After review (same day): no live remux without a header duration, and no completion on a live episode without one; pad-file layouts refused (`offset_agrees`); the first segment's PTS from `init.mp4` + `seg_00000.m4s`; the head grows to 64 MiB before "unreadable"; `drain` timeout and ffmpeg-exit detection; stdin closed once every piece is checked; the idle clock also on a short file; a 12-requeue cap; restarts over a served playlist cut into `live/<id>.new` and swap in; `/demand` no longer runs the pre-match (the job does) and never restarts a running or finished live remux; the remux never deletes or adopts under a running live job; servable needs a segment; `EpisodeOut.live_playable`; `open_confined`; `remux_live` in `SOURCE_READER_TYPES`. After the Validator's end-to-end run and T7's WebKit check (same day): `-flush_packets 1` on the live subtitle output (the ASS stayed empty until ffmpeg exited); the live target duration 20 → 8 (Safari's seekable range trails the end by 3 × the target); adoption commits `ready` before the rename, and the ready route falls back to `live/<id>` for that instant; adoption no longer holds a remux slot for two minutes (adopt at once on `ENDLIST`, else wait at most 15 s).
- 2026-10-13 — M20 T7: **live playback, client half** (§5.4a; spec FR-P8 client part, FR-S2, FR-S6, §5 Player). New pure `client/src/player/liveSeek.ts` (`planSeek`, `settlePending` with the jump at target + 6 s, `clampToFront`, `readFront`, `liveStatusLabel`, `fewSeeders`). The player measures a live stream by `live.expected_duration`, draws the download front as a second scrubber bar, turns a seek past `front − 1 s` (and a resume past it) into a pending seek with "Downloading — 43 % · 12 seeders · will jump to 12:30", holds → and End to the front, and says "Few seeders" under a fixed 3 (`/play` does not carry `min_seeders_warn`). `usePlayInfo` polls every 5 s while live and not ended (same request path as T5's 3 s pending poll), rides out a failed poll, and stops on `ended` or adoption; a failed poll no longer replaces a playing video with an error page. `HlsVideo` takes `live`: `liveSyncDuration` 86 400, `liveMaxLatencyDuration` undefined, `maxLiveSyncPlaybackRate` 1; on native HLS it seeks to `startPosition` once after `loadedmetadata`, never reading `duration`. No new dependency, no server change.
- 2026-10-13 — M20 T7 validation fixes (§5.4a): `measureDuration` keeps the expected duration after adoption until the element's is ≥ 90 % of it (a stale hls.js duration could otherwise complete the episode); seeks count the playhead as reachable (`planSeek`/`clampToFront` take `current`; Safari plays past its seekable end and reports none at first), and → / End are held to the larger of the element's and the server's front; a device copy gets no live UI and no poll (`pollWhileLive`); a pending resume reports its target; adoption and ENDLIST settle a pending seek against the element's range, and a target past the real end resolves to the end (`finalFront`); the front bar shows `max(element, server)` so it never moves back. Checked in Playwright WebKit at `TARGETDURATION:8`, native and hls.js.
- 2026-10-18 — **Next season** at a finished season's end (§5b `/play`; spec FR-S5 item 3, FR-A9, §5 Player; owner after the real-iPad check). `PlayInfo.next_season` (`NextSeasonRef`); new `services/catalog/sequels.py` (pure `season_ends_here`, `pick_sequel`, `first_regular_episode`, one-query `find_sequel`), `services/playback/next_season.py`, `wants.coverable_once_active`. Client: `useNextSeasonPress` in the player (end overlay and Next glyph) does the list write then the demand — two existing calls, no new endpoint; the demand's `coverable` reads the committed entry. No schema change, no new dependency, no new MAL-writing code (the absent case's add goes through `set_list_entry` like the show page's).
- 2026-10-18 — Next season after review (§5b `/play`): `season_ends_here` requires the stated count on a FINISHED show too; `pick_sequel` ranks only `SEASON_FORMATS` (`TV`, `TV_SHORT`, `ONA`); `list_state` is `dormant` only within `WANTING_STATUSES`; `fetchable` also accepts the current `coverable` set for a dormant/absent entry; `NextSeasonRef.aired`; `NextSeasonRef.list_state` reuses `next_season.ListState`; one `useNextSeasonPress` per player. Still no schema change, no new dependency.
- 2026-10-20 — **M20.2 Slow swarms** (§5.1a batches, `compute_wants`; spec FR-A1, FR-A4, FR-A6, FR-A11, FR-A14, FR-D2; owner). Settings `batch_prefer_ratio`, `slow_swarm_seeders`, `look_ahead_slow` seeded by data-only revision `c4b8e1f2a9d6`, read by `rules.batch_prefer_ratio` and the one-query `rules.window_rules`. `nyaa.search_for_episode(with_batches=True)` asks the pack forms beside the singles on a finished show; `jobs._prefer_batch` runs after `_pick` and before `_record_torrent`, filters packs (resolution_rank ≤ 1, no dub over a subbed single, trip floor, `nyaa.batch_beats_single`), takes the first through the unchanged `_take_batch` (`over_single=True`: a range-less miss is not tombstoned), attaches via `batch.claim_existing` when a sibling took it, else falls through to the single; the no-single fallback is gated on `not ranked`; `_retry_stalled_pack_episodes` (was `_retry_trip_episodes`) retries every pending episode of a stalled pack unless the pack is manual. `wants._thin_shows` (one UNION ALL + DISTINCT ON statement, singles via `torrents.episode_id`, packs via `torrent_files`, null seeders skipped) and `show_look_ahead` give a thin show `max(n, slow_n)`; `_reconcile(keep_in_flight=plan.look_ahead > 0)` keeps a downloading want above progress when the window shrinks. No schema change, no new dependency, no new MAL-writing code.
- 2026-10-28 — **Offline copies 1080p HEVC CRF 28; trips' copies can be re-made** (§5.3b, §5.4d, §5.4e Remake, §9 CLI; spec FR-P6, FR-A12; owner: the 720p copies were too soft on the iPad). Production `.env` sets `OFFLINE_CODEC=hevc OFFLINE_HEIGHT=1080 OFFLINE_CRF=28` (227 MB → ≈254 MB per 24 min on SubsPlease 1080p, 3.8× the encode time); the shipped defaults stay 720p H.264 CRF 26. `copies.codec_string(codec, height)` names the level by height (HEVC L93/L120/L153 at ≤720/≤1080/above; H.264 `640028`/`640033` at ≤1080/above, and `offline_encode_args` writes `-level 5.1` when `min(cap, source)` is above 1080 to match); `OfflineOut.build`, `OfflineFacts` and `episode_extras` take `OFFLINE_HEIGHT`. New `trips/remake.py` (`remake_stale`, `RemakeReport`) and `arc.cli remake-copies --trip ID | --all`; `deliver.repend` extracted from `ask_again`; `copies.made_otherwise` decides staleness. `TripEpisodeOut.etag`; client `adoptTrip(…, etag)` replaces a small copy whose ETag differs (`DownloadRecord.replacedFor`, `dropFile` shared with `remove`). No schema change, no new dependency, no MAL-writing code.
- 2026-10-28 — Remake after validation and review (§5.4d, §5.4e Delivery and Remake; spec FR-A12). `confirm_delivered` leaves a `pending` row pending when the device's ETag is not the ready copy's (the late-confirmation race). Staleness is `copies.made_otherwise` over the recorded codec/height/CRF/bitrate, not `settings_key` (its languages drift without a rendition). `remake_stale` locks every active trip holding a stale episode (id order, rows, episodes) and applies the rules to all of them; skips a delivered episode its user completed; leaves a copy under `settle.fetch_hold` alone (`RemakeReport.held`, printed); sets `available_at = now` on repended and cleared rows. Client: `replaceCopy` failure fails the record `gone`; `reasked` reset; `confirm` re-checks the ETag when it settles; `TripCopyInput.etag`. The H.264 `-level` counts `min(cap, source height)`. No schema change, no new dependency, no MAL-writing code.
- 2026-10-28 (owner) — **Any number of active trips per user, one per show; the device's room is the limit; the copy size estimate comes from the server** (§4 `trips`, §5.4d, §5.4e, §5b; spec FR-A12, FR-S9 item 8). Revision `5d3e9a7c1b20` (on `c4b8e1f2a9d6`) swaps `ux_trips_one_active_per_user` for `ux_trips_one_active_per_show` on `(user_id, anime_id) WHERE state = 'active'`; its downgrade raises while a user has more than one active trip. `trips.create.active_trip(session, user_id, anime_id)` and `active_trips(session, user_id)`; 409 `trip_active` now means "this show already has a trip". `GET /api/trips` (list, oldest first) replaces `GET /api/trips/current`. New `trips/estimate.py` (`copy_estimate_bytes`, median of the newest 20 current-key ready copies; `names.FALLBACK_COPY_BYTES` 260 MB, the 1080p HEVC CRF 28 copies measuring ~254 MB) on `TripLimits`. Everything else already reasoned per episode across all trips (delivered accounting, the device skip, `drop_queued_copies`/`_drop_unneeded_encode`, the storage hold, the sweep, `_trip_wants`, keyed per (user, episode) — safe because two active trips of one user never share an episode) and is unchanged; the copy priority stays `600 + 10 × position` within its own trip. Client: `useActiveTrips` (`['trips','active']`), `autoKeep(trips, manager)`, the show card's room check sets aside the other trips' remaining episodes at the server's estimate (`otherTripsReserve`, `TRIP_FIT_MARGIN` 1.1), the Downloads page lists every active trip. No new dependency, no new MAL-writing code.
- 2026-10-28 — Many-trips review fixes (§5.4d, §5b). The estimate is on `TripLimits` only (no client read it on `TripOut`) and is not queried for the demo account. `otherTripsReserve` applies `TRIP_FIT_MARGIN` to the reserved episodes as well as the new trip's (`fitBytes`), counts only what is still to come of a downloading or paused record, and skips an episode the viewer declined on this device.
- 2026-10-28 — `remake-copies --delivered-before ISO8601` (§5.4e Remake; spec FR-A12): `remake_stale(…, delivered_before=)` also re-pends a delivered, unreleased, unwatched row delivered before the time whose copy the settle already deleted (no copy row); a current copy row still wins; naive timestamps read as UTC. No schema change, no new dependency, no MAL-writing code.
- 2026-10-29 — M20.4 Task B: **pack hygiene after the trip 5 incident** (§5.1 step 4, §5.2 step 1; spec FR-A11, FR-L1). `InFlight.batch_root`: an unknown `batch/<dir>` is unfinished whole. `QbitClient.recheck` (`torrents/recheck`); `_sync_batch_files` stamps `completed_at` only when `_absent_on_disk` is false and the client is not checking, else resets progress; `_poll_batch` resets and rechecks an `ERROR_STATES` pack's absent wanted files on its current state, queues `qbit_reselect`, and skips the stall rule while waiting (`CHECKING_STATES`, `RECHECK_COOLDOWN`). `search_release` takes the trip pack advisory lock before its row lock, and its row locks are `FOR NO KEY UPDATE` — the deadlock root cause. The duplicate "file priorities written" lines were the deadlock's retries re-running the whole take, so no separate dedupe. No schema change, no new dependency, no MAL-writing code.
- 2026-10-29 — M20.4 Task B after validation and review (§5.1 step 4, §5.2 step 1): only stamped rows (pack in an error state, or episode still `downloaded`) and files the client lists complete are checked against the disk, so a pack erroring mid-download stalls at once as before; `sparse_file` treats a pre-allocated shell as absent; `_complete_file` refuses an absent file; `RECHECK_ATTEMPTS` = 2 then the stall rule; `CHECKING_STATES` gains `moving`, `allocating`; manual `_lock` is `FOR NO KEY UPDATE`; `search_release` stops on an unlocked past-searching read before the pack lock; the scan's fence uses the resolved downloads root and logs an unknown `batch/<dir>` once. No schema change, no new dependency.
- 2026-10-29 (owner) — **Redo a trip's copies; a broken source is redone once** (§4 `offline_copies.redone_at`, §5.3b, §5.4e Redo, §9 CLI; spec FR-P6, FR-A12; production trip 5: copies encoded from half-downloaded pack files). New `trips/redo.py` (`redo_copies`, `redo_after_broken_source`, `RedoReport`) and `arc.cli redo-copies --trip ID (--episodes N,N | --failed)`; `offline_copies.redone_at` (revision `8b6f2d4e1a73`). `offline_encode` classifies source problems (`SOURCE_GONE_MESSAGE`, `plan.SourceUnreadable`, `NO_SOURCE_DURATION`, shortfall → `BrokenSource`) and redoes the episode once when an active trip waits on it; encoder failures never. `check_probe` refuses `duration=None` (`the source reports no duration`) and `encode_copy` refuses it before encoding. `delete_episode_files` and `encoding_episode_ids` take `exclude_job_id`. No new dependency, no MAL-writing code.
- 2026-10-29 — Redo after validation and review (§5.3b, §5.4e Redo, §5.4e phase; spec FR-P6, FR-A12). `redo_copies` runs the source step first and touches the copy only when the deleter acted (or there was nothing to delete): a refusal is skipped `busy`, an unreachable client `client` (the automatic path re-raises), a copy a device is fetching `held`; every source reader (transcode, remux, live remux, copy) counts as `encoding`; the copy's file is unlinked after the deleter's client call and rows. A finished single's `torrents` row is kept as `rejected` rather than remembered (orchestrator's call), so the next search picks another release; a pack member is re-claimed as before. `trip_phase` lets a `queued`, redone copy with no job fall through to the episode's state (`PhaseFacts.redone`). `probe_problem` returns `CopyProblem(message, source)`; broken-source failures are written behind `BROKEN_SOURCE_PREFIX`, and a retried job whose row says so redoes instead of re-encoding. The automatic redo picks the first active trip whose user has not watched the episode and skips one that turned `ready` under the locks. No new schema beyond `redone_at`, no new dependency, no MAL-writing code.
- 2026-10-29 — M20.4 Task C: **a stopped pack with a wanted file still to fetch is started** (§5.1 step 4; spec FR-A11; production torrent 112 sat `stoppedDL` at 20 % after `qbit_reselect` started it mid-check). `_poll_batch` returns `BatchPoll.start` for a pack in `SETTLED_STATES` with a pending wanted row when it is not checking, not waiting on a recheck and has no re-selection queued; `poll_qbit` starts it after the flush and logs once per entry into the state (`_STARTED`). Started directly rather than through `qbit_reselect`: a wanted row is KEEP by `batch.disposition`, so the job would only rewrite an unchanged selection. The every-file-in stop and the stall rule are unchanged and decide first. No schema change, no new dependency.
- 2026-10-29 — M20.4 Task C after review (§5.1 step 4): the start waits out a pause and the storage hold (FR-T6), skips a pack whose only pending files are a recheck's absent ones or whose rechecks were given up on, counts only rows with an episode, and stops after `START_ATTEMPTS` (10) ignored starts with one error line until the memo expires a day after the first ask (not handed to the stall rule); starts go after the stops; a pack running with nothing wanted is stopped (withdraw race). Orchestrator's call: a stop made by hand in the qBittorrent WebUI is not respected — Arc is the only operator of packs on its host.
- 2026-10-30 (owner) — **A trip belongs to the device that started it** (§4 `trips.device_id`, §5.4d Auto-keep, §5.4e Create and Delivery, §5b; spec FR-A12, FR-S9 item 8). Several open devices each ran auto-keep on the same trip and fought over its rows (a copy settled after one device's confirmation never reached the iPad; re-made copies were fetched everywhere). Revision `3f7a1c9e5b42` (on `8b6f2d4e1a73`) adds nullable `trips.device_id` (String(36)). `POST /api/anime/{id}/trip` requires `device_id` (`parse_device_id`, 422); `TripOut.device_id`. `confirm_delivered` / `release_delivered` / `ask_again` take the caller's device and refuse another with 409 `trip_other_device` (`TRIP_OTHER_DEVICE`, `deliver.device_may_act`); a null-device trip is claimed by the first confirm or "again" naming a device (the one-way migration for production's running trip). Device id optional on those three routes so a cached client keeps confirming an unclaimed trip. Client: `DownloadManager.thisDevice()`, `tripIsHere`, `useThisDevice`, foreign trips skipped by `autoKeep` and the room reserve, shown "Kept on another device" with only Cancel; 409 `trip_other_device` ends confirmation without touching the file. No new dependency, no MAL-writing code.
- 2026-10-30 — Task D after review (§5.4d, §5.4e Delivery, §8 CLI; spec FR-A12, FR-S9 item 8): `arc.cli trip-device --trip ID (--device UUID | --clear)` over new `trips/device.py` (`assign_device`, `canonical_device_id`; `api.devices.parse_device_id` now delegates to it) so production's trip 6 is assigned to the iPad right after the deploy; `ask_again` claims only after the `trip_not_active` check; a pg test races two devices' confirmations of an unclaimed trip (one succeeds, one gets `trip_other_device`, one device recorded). Client: tri-state `tripPlace` (`here`/`elsewhere`/`unknown`) — neutral rows while this device's id is unread; Choose pack only on this device's trip; the launch no longer awaits the id; the Downloads empty state is reworded when only another device's trips are listed. No schema change, no new dependency, no MAL-writing code.
- 2026-10-30 (owner) — **A held copy is never destroyed, and "delivered" means verified** (M20.4 E, server; §4 `offline_copies.sha256`, `device_holdings` detail, `device_reports`; §5.3b Job; §5.4e Delivery, Lost copies, Settle, Sweep; §5b; §8 CLI; spec FR-A12, FR-A15, FR-P6, FR-S9 item 10, FR-T7). Episode 15 of trip 4 was confirmed at 03:30, its server copy settled at 04:30 as designed, the device later lost its file, and the re-download got 404. One revision `a7c2e4f9d1b3` on `3f7a1c9e5b42`. The encode hashes the copy before it goes `ready` (`TripEpisodeOut.sha256`, `OfflineOut.sha256`); a confirmation whose `sha256`/`size` is not the ready copy's is 409 `copy_mismatch`; the settle, the release's second ending and the sweep's safety net keep a delivered copy of an active trip until its user completes the episode (`rules.held_episode_ids`), a trip's end queues its settles (`names.enqueue_trip_settles`: cancel, the finishing confirmation; the sweep through its safety net), and confirmations no longer queue their own settle while the trip is active; holdings take `{episodes: [{episode_id, etag?, size?, sha256?}]}` beside the old shape and re-pend a delivered row the trip's own device left out (`trips/lost.py`, 5-minute grace, not at the 500 cap, not for a watched episode); `POST /api/devices/{id}/report` + `device_reports` + `arc.cli device-report` (new `services/devices/reports.py`, 20 per device, 10 devices per user). No new dependency, no MAL-writing code.
- 2026-10-30 (orchestrator, under the owner's "a held copy is never lost mid-trip"; review of M20.4 E) — **A trip is held until its deadline** (§5.4e Create, Delivery, Lost copies, Settle, Sweep; §5.3b Job; §5.7 Idle copies; §5b; §8 Caddy; spec FR-A12, FR-A15, FR-T7). `names.FINISH_ON_LAST_CONFIRM` (moved from `deliver`) is now **off**: a trip with nothing pending stays active until the sweep ends it after `deadline_at` (`may_end`; `finished` only when every row is delivered), so the keep rule and the lost-copy re-pend cover its whole life; `True` restores the old behaviour in full. `create_trip` ends the show's active trip first when nothing of it is pending (settles at +1 h). Re-pend runs only on the `episodes` holdings shape, counts distinct ids against the cap, locks episodes in one sorted statement, and a `full` entry stores no detail. A `full` confirmation ignores etag/sha256/size. Retention spares held copies (idle rule, grace sweep, floor, admin delete: `keep_copy`), and a held copy never pins its source (release's second ending deletes the rest, the settle hands leftovers to it). The encode hashes the staged file under a heartbeat. The report route reads its own body under a 256 KiB cap before parsing, `kind` is a machine word, NUL is refused; Caddy caps `/api/*` bodies at 1 MB. The copy figure is ≈260 MB.
- 2026-10-31 (owner) — The held-trip policy is **confirmed**: trips stay active until complete or deadline, the small copy stays until a watch confirmation or the deadline. `names.FINISH_ON_LAST_CONFIRM` stays off; the "revertible pending the owner" note no longer applies.
- 2026-10-31 (owner) — **A trip ends when its last episode has been watched** (M20.4 F; §5.4e Sweep and the progress hook; spec FR-A12, FR-T7). "The trip should end when the last episode has been watched": the sweep's pass (2) first asks `end_if_complete` (under the trip's `FOR UPDATE` lock; `trip_complete`, pure) — every row's episode completed by the trip's user, any row state — and ends the trip `finished` with `ended_at`, expiring its still-`pending` rows (a `pending` row lives only on an active trip, which `holds_trip_episode` relies on); pass (3) in the same sweep then settles its copies. `record_progress` queues the deduplicated `trip_sweep` when a newly completed episode is on one of the user's active trips (`rules.on_active_trip`). `create_trip`'s `_end_finished_trip` applies `end_if_complete` first too, so a fully watched trip with a row still pending no longer blocks the next one with `trip_active`. `enqueue_trip_sweep` queues one follow-up behind a running sweep (`exclude_job_id`). "Watched" is one shared predicate, `rules.completed_by` (Arc completions only; MAL-only progress falls back to the deadline). This narrows the 2026-10-30 entry's "a trip with nothing pending stays active until the sweep ends it after `deadline_at`": that still holds for a trip not yet fully watched; `may_end`, `ending_state` and cancel are unchanged, and `FINISH_ON_LAST_CONFIRM` stays off. No schema change, no client change (`GET /api/trips` lists active trips only, so a finished trip leaves the panel and auto-keep, and its watched files go by `removeWatched` as before), no new dependency, no MAL-writing code.
- 2026-11-03 (owner) — **M21: any episode on click, walking a show, rewatch mode, demo removal, pack hygiene** (§4 `watch_progress.finished_at`, `rewatches`, `walks`, `pack_picks`, `awaiting_pick`, settings `demand_max_open` and `batch_sweep_dry_run`, `users.is_demo` dropped; §5.1 and §5.1a "M21" window and demand rules; §5.2 step 4 pack pick; §5.4 and §5.4a click, rewatch control and `/play` for any aired episode; §5.5 step 6 the latest finish, walks and the rewatch branch; §5.7 latest-finish anchor and the leftover sweep; §5b; spec FR-A1, FR-A4, FR-A8, FR-A14, FR-W7, FR-T1, FR-D5). Owner: "we should make it so that every episode on every show is playable when clicked on, the episode goes into download and the video starts playing. also we will introduce a rewatch path, that will follow the same logic of normal shows, but not changing the mal entry." The five remaining calls accepted on recommendation ("go"): "Try episode 1" folded into the click; a demand can be withdrawn; Next season in a pass carries the rewatch only to a sequel with progress or completed; a pass on an airing show ends at the newest aired; How Arc works removed. Built in M21 (T1–T10, roadmap): this text is the target, and the "M21" markers say what is not live until then. Five schema revisions (R1 `finished_at` with backfill, R2 `rewatches`, R3 `walks`, R5 drop `users.is_demo`, R6 `pack_picks`) and two seeds (R4 `demand_max_open` = 3, R7 `batch_sweep_dry_run` = true), one Alembic revision each; `wants` unchanged (`demanded_at` is the last click). No new dependency. Rejected: a `pass` column or `rewatch_progress` table (a row per pass, where one timestamp against the pass start suffices); deriving walks from `watch_progress` (pre-deploy rows would start walks on long-dropped shows). Small calls (orchestrator): `demand_max_open` 0 = no cap; a pack pick pending D days auto-dismissed; the leftover sweep starts dry with a 1-hour mtime floor; `UserOut.is_demo` kept as constant `false` for one release.
- 2026-11-03 (orchestrator's call, reported to the owner) — **A rewatch pass keeps its tail, ends at the server's time, and replays fail closed** (M21 T2; §5.5 step 6; spec FR-W7 item 4, FR-M7, FR-S8). The player keeps reporting through the credits after a pass ends, and a pass sets no `completed`, so those reports would newly complete the episode in normal mode and write the list and MyAnimeList. A non-manual report after the user's latest pass ended (off or finished) is judged in that pass when the episode was finished in it, the row was already at or past the mark, and either it is the episode on which the pass ended (ended `finished`, number at or past the pass's last number as it stood at `ended_at`; for good) or the report is within `TAIL_GRACE` = 1 h of the end (`rewatch.tail_applies`, pure). A pass ends at the server's `now`, never a replayed stamp (an end in the past pushed later queued records of the same pass into normal mode). A replay whose time the 30-day sync clamp moved is judged by its unclamped time, and failing that by any pass overlapping the span (`rewatch_judged`). With it: a completion in a pass, a pass ending and an un-mark clearing a pass finish queue `compute_wants`; a manual mark moves no walk (FR-A1 (b): a walk counts from the episode being played); `trips.rules.completed_by(user, since=trips.created_at)` accepts `finished_at >= since` (a pass finish during the trip is a watch confirmation, owner 2026-10-31's rule; an older pass's is not); a normal-mode offline un-mark is stale against the later of `completed_at` and `finished_at`. Every rule here only ever removes list and MAL writes. No schema change, no new dependency.
- 2026-11-03 (orchestrator's call, reported to the owner) — **A demand ends into an ordinary want when something else still wants it; a demand's row is neither trip-only nor a sample; a walk ends by being deleted where the user ends it** (M21 T3 and its review; §4 `walks`, §5.1a "M21 window and demand rules"; spec FR-A1, FR-A10, FR-A14, FR-T2, FR-W7). A finished or stale demand that a window (a held show's pre-cap window included), walk, pass, sample or trip still asks for loses `demanded_at` and lives on under that source's rules; only a stale demand nothing else wants ends — dropped when its episode is ready, deleted otherwise — and its download is cancelled; only a click makes a demand again. The demand upsert clears `trip` and `sample` so trip cancel/release and the sample cancel never stop an open demand. A walk is deleted (`acquisition/walks.end_walk`) by the user's Arc-side status change to dropped/on hold/completed, by FR-W5's auto-complete and by a rewatch pass ending (when the walk moved during it); the earlier reading of the entry as it stands is withdrawn, because FR-S4's list advance on finishing an episode of a dropped or on-hold show stamped the entry in the instant the walk moved and ended every walk on its own completion (review). Withdrawing a demand asks the user's plan while the row is still a demand (so it cannot make its own show an occupant), then keeps the row live as an ordinary want when the user's own plan (admitted window, walk, pass, prefetch) or a pending trip of theirs still wants the episode; otherwise it shelves the row at once (`REASON_WITHDRAWN`, kept on a held show, relabelled on an unfollowed one, deleted on a followed admitted show by the ordinary left-the-window rule) and releases or cancels the episode through the existing cancel path, which keeps it for another user or a trip — paused or not. On a held show it stays shelved until admitted, so a withdrawn demand never holds a slot. An undo from the write log that restores dropped/on hold/completed ends the walk like the list write (`api.mal.revert`); a progress report recorded before a walk ended and replayed after it can recreate the walk until it lapses (accepted). The slot occupancy rule and the 2026-10-20 in-flight rule are unchanged, held shows included. No schema change, no new dependency.
- 2026-11-03 — M21 T4: **the read API** (§5.4a "/play for any aired episode", §5b `/play`, `GET /api/anime/{id}`, `GET /api/home`; spec FR-A14, FR-W1, FR-W5, FR-W7, FR-S5 item 3). New `acquisition/demand_gate.py` (`DemandGate`: open demands, `demand_max_open`, pause, hold; `refuses(episode)` in the demand's own order, `refusal()` for the page) replaces `wants.coverable`, `coverable_once_active` and `_Plan.covers`, which are deleted. `/play`: any aired not-ready episode the caller has no want on answers `pending` with `demanded: false` (no write); `pending.demanded` is "an open demand"; `pending.note` for a pack, a live refusal of the current download or a release named `.mp4`, only while downloading; `awaiting_pick` constant false until T7; the episode's watched fields through `watch_view`. `NextSeasonRef.rewatch_carry`. `AnimeDetail.demand` (`ShowDemandOut`), `.rewatch` (`RewatchOut`, moved to `anime_schemas`), `EpisodeOut.demanded`, `fetchable` = aired ∧ not ready, `sample` always null. `ready_to_watch` in one query with three branches; home rows of a show in a pass carry the pass's marks. No schema change, no new dependency.
- 2026-11-03 (orchestrator's call, reported to the owner) — M21 T4 fix round: **Continue watching reads the pass** (§5b `GET /api/home`; spec FR-W1, FR-W7 item 2). `playback.progress.continue_watching` outer-joins the viewer's open `rewatches` row and keeps, for a show in a pass, only `watch_progress.updated_at >= started_at`; a pre-pass partial is on Ready to watch's pass branch instead, so the two shelves never both offer one episode. Another user's pass changes nothing; the resume position is untouched. Same round: `catalog.airing.has_aired` is the one "aired" rule (moved from `next_season`), `is_aired` answers false for a `NOT_YET_RELEASED` show whatever its dates, and the Next-season offer's gate is handed the sequel's own aired answer. No schema change, no new dependency.
- 2026-11-04 (orchestrator's call, reported to the owner) — M21 T5: **the retention anchor is the latest finish, and a finish is not a partial** (§5.7; spec FR-T1, FR-W7 item 4). `retention/sweep._facts` reads `max(greatest(completed_at, finished_at))` (per row the newer of the two, NULLs ignored, as `GET /api/progress/completed` answers), without the `completed` filter, so a rewatch pass finish (which never sets `completed`) is a fresh watched anchor: deletable `watched_grace_hours` after it. Hold (b)'s partial fact additionally requires `finished_at IS NULL OR finished_at < updated_at`: otherwise a pass finish (`completed = false`, position at the end) read as a partial watch and held the file D days, and the floor skipped it for 24 h. A later report below the mark (a genuine partial replay) still counts. Demand and walk files follow the existing rule (no live want + anchor + grace), pinned by tests. No schema change, no new dependency, no MAL-writing code.
- 2026-11-04 — M21 T6: **the client** (§5.4 "M21 client as built"; spec FR-A14, FR-W7, FR-S5 item 3). Every aired episode on the show page is a target (`fetchable` from the server, demand flag for a not-ready row, Play chip with the M21 hint); "Fetching on request" with a ✕ that withdraws (`withdrawDemand`); the page's `demand.refusal` applied per row as `ShowDemandOut` documents it, said in the row with the open demands for the cap, never navigating; the hero offers the first unwatched aired episode; `RewatchControl` and its badge; "Try episode 1" and its hooks deleted, `sample` typed null. The player demands on `pending.demanded` not true once per open, shows `pending.note`, the `unavailable` sentence, a Review link for `awaiting_pick`, the cap's open demands, the rewatch-ended receipt and no "Marked as watched" in a pass; Next season in a pass opens the sequel's pass instead of writing the list. New shared `components/OpenDemandLinks.tsx`. No new dependency, no server change. The optional Home "Rewatch" label is not built: no home row says a show is in a pass.
- 2026-11-04 (orchestrator's call) — M21 T6 fix round: **withdraw anywhere, and the cap does not stop a download already coming** (§5.4 "M21 client as built"; spec FR-A14). Every demanded row offers the ✕ ("Requested" once ready), and the cap's list of open demands carries a ✕ per row on the show page and in the player. A `demand_cap` 409 on an episode still on its way for a window or walk is said above the pending view while `/play` keeps polling; on one with nothing coming it is the refusal view and the poll stops. The hero plays a device copy without a demand, as the row does. No new dependency, no server change.
- 2026-11-04 — M21 T7: **pack match review as built** (§5.1 job list and "Pack picks and the batch poll", §5.2 step 4 "As built", §5b review rows; spec FR-A4). New `acquisition/pack_picks.py` (pure `pick_eligible`/`identification_refusal`/`stale`; `open_pick`, `pick`, `dismiss`, `reconcile`), `batch.pick_candidates` (the per-file reading `plan_files` uses, factored out as `_file_number`), job type `qbit_forget_pack` (per torrent, priority 60; deletes only a tombstoned hash), `PACK_PICK_REASON` in `models/acquisition.py`, `EpisodeOut.awaiting_pick` (derived from state and reason), `PendingOut.awaiting_pick` (a pending row, the episode `unavailable`/`wanted`), `ReviewSummary.packs`. Calls inside the plan: the held pack gets `torrent_files` rows for **every** file, not only the videos (`qbit_reselect`'s listing gate needs one row per file); a pick requires the episode `unavailable`/`wanted` with no other live claim (409 `episode_moved_on`); D is floored at one day for a pick; a dismiss leaves the episode `unavailable` with `UNREADABLE_BATCH` for the daily revival rather than searching at once; the reconciliation runs at the head of `compute_wants`, asking the client only while a pick is pending; the routes are admin-only (the §5b row said `any`); the show row's Review link is admin-only.
- 2026-11-04 (orchestrator's call after the Validator and Reviewer) — M21 T7 fix round 1 (§5.1 "Pack picks and the batch poll", §5.2 step 4 "As built", §5b). A pick obeys the pause and the storage hold (409 `acquisition_paused` / `storage_held`, nothing written). The pick reconciliation takes `lock_wants` before the pick rows. An empty client listing is "unknown", and "gone" needs a pick older than an hour. A pick clears every other row's parser reading on its pack. A search that raises after holding a pack deletes it from the client best-effort. Dead picks (no live want; on its way from a live claim or single) are dismissed by the reconciliation; the age rule waits out a pause or hold. `pick_eligible` loses its always-false `chosen`. `awaiting_pick` has one rule for the show row and `/play` (a pending row, the episode `unavailable`/`wanted`). `_thin_shows` skips an `awaiting_pick` pack. The player's Review link is admin-only like the show row's.
- 2026-11-04 — M21 T8: **the leftover pack files sweep as built** (§5.7 "Leftover pack files", §5.4 admin tabs, §5b preview row; spec FR-T1). New `retention/batch_sweep.py`: pure `leftover_reason(FileFacts)`, `leftover_files(session, settings, qbit)` and `sweep_leftovers(…, dry_run)`; `delete.remove_file` and `delete.prune_empty_dirs`; a step in `retention_sweep` after the floor eviction, dry while `batch_sweep_dry_run` or `RETENTION_DRY_RUN`. Calls made inside the plan's rule, reported for objection: `in_flight().holds` applies only while the pack is in the client and still owes Arc an incomplete wanted file (applied always, it would keep every withdrawn partial — the bytes the rule is for); a held pack (`awaiting_pick`, `cancelled`, pending pick, client checking) is kept whole; a file the client does not list is kept while the pack is in the client; a pack gone from the client loses its emptied directory, one still in it keeps it; sizes are allocated bytes; the preview adds `batch_sweep_dry_run` and `leftover_checked` beside `leftover_files`/`leftover_bytes`. No schema change, no new dependency.
- 2026-11-04 (orchestrator, after the Validator and Reviewer) — M21 T8 fix round 1: **the leftover sweep fails closed on "gone" and repairs the client** (§5.7 "Leftover pack files", §5b preview row; spec FR-T1). Leftovers only from packs that are finished or gone — a downloading pack (in the client with an incomplete wanted file) is kept whole, superseding the "fence only while downloading" call above. "Gone" takes a non-empty category listing without the pack, `has(hash)` false in any category, and the row already `missing`/`stalled`/`unreadable`; an empty listing is unknown (preview `leftover_checked: false`). Each pack the client still holds that lost a file is rechecked once per run; the client and the rows are re-asked per pack right before its first unlink; a failed step rolls the session back so the later steps run. The preview's `batch_sweep_dry_run` is the effective state (setting or `RETENTION_DRY_RUN`). `CHECKING_STATES`/`ERROR_STATES` moved from `acquisition/jobs.py` to `acquisition/qbit.py`. No schema change, no new dependency.
- 2026-11-04 (orchestrator, after the Reviewer) — M21 T8 fix round 2: **"downloading" is also the client's word** (§5.7 "Leftover pack files"). A pack is kept whole while the client reports an active-download state (`downloading`, `forcedDL`, `stalledDL`, `metaDL`, `forcedMetaDL`, `queuedDL`) or lists any file switched on and incomplete, whatever the `torrent_files` rows say — at planning and again right before the first unlink. The set is spelled out in `retention/batch_sweep.py` (`FETCHING_CLIENT_STATES`) because the poll's `ACTIVE_DL_STATES`/`METADATA_STATES` live in `acquisition/jobs.py`.
- 2026-11-04 — M21 T9: **the demo removal as built** (§4 `users`, §5b auth/users rows, §5.4d device holdings; spec FR-D5 retired). Revision `91b56c5bdf4a` drops `users.is_demo` (no row deleted; the downgrade re-adds it `NOT NULL DEFAULT false`). Every demo 403 is gone — pins, `POST|GET /api/episodes/{id}/offline`, `/media/{id}/episode.mp4`, `/media/{id}/offline.mp4` and `may_fetch_copy`, device holdings and reports, manual release choice (`ManualForbidden` removed), trip creation (`TripForbidden` and `DEMO_REFUSED` removed) — and the normal rules apply to every account; `episode_extras(offline_demo=…)` and `OfflineFacts.demo` are gone, and the show page reads the copy estimate for every caller. `UserOut.is_demo` stays as a constant `false` (deprecated, removed next release); `PATCH /api/users/{id}` and `/me` answer 422 for an `is_demo` body. `arc.cli demo-list` keeps its name and drops `--demo`. Client: `User`/`AdminAccount`/`UserPatch` lose the field and `isUser` no longer checks it; the Users tab loses its Demo column and toggle; `Layout` loses `HOW_NAV`/`mainNav(isDemo)`, offers Downloads to every account the browser can keep files for, and `OfflineStrip` always links to Downloads; `RequireAuth` calls `useDownloadsSession(id)`; `DownloadManager` loses its `demo` field, `setOwner`'s options and the 403 stop; `keepsTrips` no longer checks the flag; Home loses the How Arc works strip; the page, its test and its route are deleted. No non-demo entry point linked to the page.
- 2026-11-04 — M21 T10 (integration): **pick reconcile order, two-pass "gone", `in_rewatch`** (§4 `pack_picks.absent_since`, §5.1 "Pack picks and the batch poll", §5b `GET /api/home`; spec FR-A4, FR-W7). The pick reconciliation reads the client's listing before `lock_wants` (the wants lock is no longer held across an HTTP call; the pick rows are still locked after it). A held pack counts as gone only when two passes at least `GONE_AFTER` apart both miss it: revision `1e9bbaa45bb6` adds nullable `pack_picks.absent_since` (the first miss; cleared on a sighting), replacing "older than an hour"; a pick opened after the listing was read is judged unknown (`reconcile`'s `listed_for` is required; `None` judges every pick). Fix round 1: a pack found gone dismisses every pending pick on it in that pass, and the job commits before listing the client. `PICKABLE_STATES` moves to `models/acquisition.py` beside `PACK_PICK_REASON`, so `api/anime_schemas.py` and `api/playback.py` stop importing the `pack_picks` service. Home episode rows carry `in_rewatch` and the 16:9 tiles a "Rewatch" label (the plan's optional item, built on the orchestrator's call). New `tests/slow/test_m21_flow.py`: demand on a completed show, a rewatch pass, the cap race. No new dependency.
- 2026-12-25 (owner) — **M22: redesign with motion, subtitles above the bar, account email, full job control, keep one episode** (§1 Styling, Auth and the new Email row; §2 "Job control (M22)"; §3 layout and the new "Client shell and design tokens (M22)"; §4 `password_resets`, `invites.sent_at`, `jobs.stop_requested_at`/`stop_requested_by`/`log_tail`, `job_type_pauses`, `wants.kept_at`, setting `keep_max_open`; §5.1a "M22 kept episodes"; §5.4a subtitles above the controls; §5.4d keeping an episode the server lacks; §5b auth, users, admin email, jobs, offline and home rows; §7 reset tokens and redaction; §8 Caddy; §9 SMTP and reset env; spec FR-S11, FR-E1–FR-E4, FR-D6, FR-A17, FR-W1, FR-S5). The owner approved a redesign of every page from a mock (ground #0A0F0D, surface #111916, accent #2FD6C3, amber #F5C451, Sora and Inter self-hosted same-origin, floating glass top bar with a pill segmented nav, phone pill tab bar, banner hero, rails, chips, pill buttons) with required motion; subtitles always above the playbar while it shows; password reset with email; full job control; a single-episode download without a trip; and a native iPad/iPhone app as M23. Orchestrator's calls on the owner's delegation ("i trust you to make it awesome"), revertible: motion is CSS only, no library; the additive `arriving`/`demand`/`keep` fields on `GET /api/home`; email through stdlib `smtplib` in `asyncio.to_thread`, no new dependency, SMTP from env only; the job-control schema with `log_tail` and a stored pause table, in one revision; `POST /api/jobs` narrowed to an allow-list; the keep's own cap `keep_max_open` (default 5; offered to the owner, not objected to), a kept episode prepared for streaming as normal rather than through the trip-only path, and shelved `kept_on_device` once the device reports it; burned-in subtitles handled by fitting the picture above the bar; bearer-token sign-in deferred to M23. Three linear revisions, T4 → T5 → T6. New dependency: none decided — how the two font files are packaged is open (spec §9). Rejected: the Motion library (nothing in the mock needs springs, shared layout or drag); `aiosmtplib` (a dependency for a handful of messages a month); reusing the trip-only copy path for one episode (tied to trip rows); storing a raw token anywhere, the queue included (the job mints it). Small calls (orchestrator): a stopped job ends `cancelled` with "Stopped by an admin (<email>) at …" (no enum change); stop requests polled every 2 s; Release after 60 s unanswered or a stale heartbeat; Run now makes a job due now with priority ≤ 1 and never bypasses a pause; forgot-password limits 5 per IP and 3 per address an hour; email bodies plain text.
- 2026-12-25 (owner, later) — **Motion library and font packages.** The motion layer uses the `motion` package (LazyMotion + `domAnimation`) instead of CSS only, and Inter and Sora come from `@fontsource-variable` packages; both are new client dependencies the owner approved (§1 Styling, §3 "Client shell and design tokens (M22)").
- 2026-12-25 (M22 T1a) — **Tokens, fonts and motion layer as built.** Latin-only `@font-face` in `client/src/fonts.css` instead of the packages' all-subset stylesheets; metric-matched Arial fallbacks; `MotionProvider` in `components/ui/motion.tsx` also skips Motion animations under reduced motion; sliding indicators animate measured `x`/`scaleX` because `domAnimation` has no `layoutId`; Vitest makes Motion's frame loop synchronous (`test/motionFrames.ts`) and stubs `matchMedia` (`test/matchMedia.ts`); the Styling row's leftover "no animation library" rationale corrected (§1, §3 "Client shell and design tokens (M22)").
- 2026-12-25 (M22 T1a fix) — **Motion test contract and glass alias.** The synchronous test frame loop stranded Motion's jobs; frames now run as microtasks and tests call `await flushMotion()` before asserting on motion. Reduced motion skips animations through `MotionConfig skipAnimations` plus the global flag. `--arc-surface-raised` aliases the new translucent `--arc-glass-raised`, not the solid raised surface (§3 "Client shell and design tokens (M22)").
- 2026-12-25 (M22 T1b) — **Primitives as built.** `Chip` gains a state role (`tone`, a labelled `<span>`) beside the M15 filter toggle; `Shelf` becomes `Rail` with `Shelf` kept as an alias; new `IconButton`, `GlassBar`, `PillTabBar`, `ProgressBar`, `PosterCard`, `LandscapeCard`, `SideCard`, `Avatar`, `Stagger`, `SlidingIndicator`. The sliding pill measures in a passive effect (a parent's ref is attached after its children's layout effects) and remounts per change with the old place as `initial` (`x`, `scaleX` ratio); hover is an overlay's opacity, press a motion-safe scale (§3 "Client shell and design tokens (M22)").
- 2026-12-25 (M22 T1b fix) — **Primitives never set `position`; the pill slides at its target size.** `HOVER_SHEEN` and the state chip had `relative`, which beat a caller's `absolute` by class order and dropped the rail arrows into the flow; containing blocks now come from `scale-100`. The sliding pill animates only `x` on a kept element (no `scaleX` squash, mid-slide changes continue), measures against an inner track, re-observes added items; `indicatorTransition` is a 240 ms ease-out quint with the ink swap at 40 ms (§3 "Client shell and design tokens (M22)").
- 2026-12-25 (orchestrator, T4 fix round 1 on the Reviewer's findings) — **Job control hardening** (§2 "Job control", §4 `jobs`, §5b jobs rows). Stops, cleanups and log tails are keyed by run (`(job id, started_at)`), and the stop cleanup locks the row and runs only for its own run; cleanups merge the payload in SQL; a swallowed stop is logged and uncancelled, and `_stop` never swallows its caller's cancellation; a release with Cancel gets the type's cleanup from the worker's watcher (`clean_up_released`, every 30 s and at start-up); a stopped row is never requeued by a restart, the stale sweep or the drain; `poll_qbit` and `mal_import` are `never`; Stop on a `never` type is recorded (409) and opens Release after 60 s with a release warning; recurring runs answer 202 only for a new row; the log tail is kept only for runs that did not end `done` or warned, and is in the detail only; `ix_jobs_type_last_run` and `ix_jobs_stop_requested_by` added to the same (unreleased) revision.
- 2026-12-25 (Writer, M22 T5) — **Account email and password reset as built** (§4 `password_resets`, `invites.sent_at`; §5b auth, users, invites, admin email rows; §7 reset tokens; §8 Caddy; §9 SMTP env). Revision `48d8ce63ddee` on `0996697f79a9`. Where it differs from or adds to the plan: `password_resets.created_by` is indexed; the 409s read `email is not configured` and `this account is deactivated` (sentences, like every other detail, not codes); the reset POST answers 200 `UserOut`; a wrong current password on a change is 400 (a 401 would log the client out); a change also expires the user's unused reset links, and any new link (either delivery) expires the earlier ones, so a user has at most one live link; the self-service job records its row id on its own payload so a retry reuses the row; the test message is its own job type `email_test` (one attempt); the four email types are `interrupt` and pausable (group Accounts); the reset-link routes and the change route have their own limiter instances, configured like the invite routes and like login. No new dependency, no client change.
- 2026-12-25 (Writer, M22 T5 fix round 1, on the Reviewer's and Validator's findings) — **Forgot-password hardening and token hygiene** (§4 `password_resets.revoked_at`, `invites.emailed`, both in revision `48d8ce63ddee` amended in place before release; §5b forgot, admin reset and invites rows; §7 reset tokens; §8 Caddy; spec FR-E2). Caddy sends no Referer from the token pages and drops it from its access log; a self-service request kills only earlier self-service links, and sends nothing within 10 minutes of an emailed link; nothing is queued while email is not configured; the job removes the address from its payload once resolved; each mint restarts the link's lifetime; deactivation revokes links; an invite to be emailed is normalised and validated at the route; one shared redaction pattern. Reported, not fixed: Caddy's error logger is not filtered.
- 2026-12-25 (Writer, M22 T5 fix round 2) — **Token redaction everywhere, one email per request** (§7 reset tokens, §8 Caddy). Caddy's default logger gets the access log's URI regexp and Referer delete in a global options block, so its error lines (a 502 while the api restarts) no longer print a token; checked live in `caddy:2` with an unreachable upstream. Both Caddy patterns and the app's `SECRET_URL` are case-insensitive. A self-service reset job locks the account row before its quiet-period check, and an unsent link made in the quiet period counts as one on its way, so two jobs for one address send one email and leave one live link. A job without `ttl_minutes` gives the link `PASSWORD_RESET_TTL_MINUTES` (the `expires_at - created_at` fallback is gone).
- 2026-12-25 (M22 T3) — §5.4a subtitles above the controls updated to the overlay as built: cues rendered from `cue.text` as React nodes (not `getCueAsHTML`), the track `showing` only in picture-in-picture / native fullscreen, `useBarClearance` measuring the bar from layout offsets, one 12 px gap for both the drawn cues and the burned-in fit, burned-in detected from `episode.rendition` (`kind`, `subtitle_lang`).
- 2026-12-25 (M22 T12a) — **The Admin Jobs tab's controls as built** (§2 "Job control", "The Admin Jobs tab as built"). Client only; no server change. The client computes Release's availability from the summary's `worker.alive` and `stop_requested_at` + 60 s (the server has no per-row `releasable` field and re-checks); the duplicate-run warning for an interruptible type and "Stop records the request without interrupting it." are client sentences (the server sends `release_warning` only for `never` types and `RELEASE_LATER` only in the 409); the typed confirmation is the job's number; the paused-types chip sits at the top of the Jobs tab (the Admin header chip is left to T12b, which owns `Admin.tsx`; `PausedTypesChip` is exported for it).
- 2026-12-25 (Writer, M22 T11) — **Sign-in, invite, forgot, reset and account pages as built** (§3 layout and "Client shell and design tokens (M22)"; spec FR-E1–FR-E4). Client only. The reset page strips the token from the address bar with `history.replaceState` and keeps it in component state; a bare `/reset-password` route catches a reload. The forgot page's confirmation is a client constant, not the response body. Account is the sheet's last entry. `AuthShell` gained `Field`; `authErrorMessage`'s 429 wait reads in minutes past 90 s (`waitPhrase`). No new dependency, no server change.
- 2026-12-25 (M22 T2) — **Shell and navigation as built.** Route cross-fades are asked for once, by wrapping `router.navigate` (`withRouteTransitions`, `app/router.tsx`), not per link; no transition into or out of the Player or when only the query changes. The account sheet is a dialog (popover on wide screens, modal bottom sheet on phones, portalled out of the blurred bar); the brake chip sits in the bar and again above Log out; the downloads badge counts this device's queued, preparing and downloading copies; the phone tab bar is named "Main" like the wide nav; "Watch Now" is "Home" in the shell (§3 "Client shell and design tokens (M22)").
- 2026-12-25 (M22 T2 fix round 1) — **Route transitions guarded at the source; search collapses below 1024 px.** react-router replays a transition on a POP to any path one once left from, which faded Back out of the Player; `withRouteTransitions` now also wraps `router.subscribe` and drops refused transitions, so none ever runs into or out of the Player, under reduced motion or for a query-only change, POP included (POP between ordinary pages may fade). Below 1024 px the wide bar shows a search button that opens the field; shell targets are all ≥ 44 px (§3 "Client shell and design tokens (M22)").
- 2026-12-25 (M22 T6, Writer) — keep one episode built as §5.1a "M22 kept episodes" describes; as-built notes added there. Revision `658851e3b349` (`wants.kept_at` + `keep_max_open` seed) on `48d8ce63ddee`. The fetching answer reuses `OfflineOut.state` (`'fetching'`) rather than a new `status` key. A `kept_on_device` drop is left as found by later reconciliations (not relabelled, not deleted on a followed show) so the G-day anchor holds; `demand.withdraw` treats a live keep on the row as still followed. No new job type.
- 2026-12-25 (M22 T6 review round, on the Reviewer's findings) — **A keep needs its own request.** `POST /api/episodes/{id}/offline` is back to its pre-M22 contract (404 on a not-ready episode, `OfflineOut` without `episode_state`/`seeders`; `GET`/`DELETE …/offline` likewise unchanged/removed), because the installed client re-sends it with no press; new `POST|GET|DELETE /api/episodes/{id}/keep` (`api/keeps.py`, `KeepOut`, §8). A repeated press on an open keep restamps `kept_at` at most once an hour (`keep.RESTAMP_EVERY`) and starts no search or job; a press on a ready episode answers 200 `ready`. One definition of an open keep (`wants.open_keep_clause`, with the D-day cutoff) shared by the cap, `open_keeps`, `keep_is_open`, `demand.withdraw` and `_kept_wants`; `keep()` re-reads the episode under the want lock. `demand._aired`/`_raise_queued_search` are public as `episode_aired`/`raise_queued_search`.
- 2026-12-25 (M22 T13) — **Browse pages restyled** (Schedule, My List, Browse, Recommendations; client only, no behaviour, route or label change). Sora titles; the new primitives (`PosterCard` in `AnimeCard`, `ProgressBar` for My List's season progress, state `Chip`s for the imported badge, airing state, Today and the runs left today, `Button` for the season, page and timezone controls); skeletons drawn in each page's final layout. Entrances: a list shown from a cached answer is there at once on the page's first paint, a list that arrives later (or a new view: a moved day window, a new run) rises in, and a refetch never replays it — `useEntrance` (`client/src/lib/entrance.ts`) feeds `Stagger`'s `appear` and `ProgressBar`'s `grow`; Schedule's rows use the CSS `stagger` utility, fixed per column at mount, so each stays the list's own `<li>`. Schedule's followed-row rule and today's heading moved from ember to teal.
- 2026-12-25 (CI flake fix) — **`run_ffmpeg` waits for its progress reader on every exit** (§2 "Job control"). A stop or drain that landed while the reader task was mid-`commit()` on the handler's session left that commit running when `run_ffmpeg` re-raised (a `gather` that fails does not wait for its other children), so the runner's `rollback()` and the session's `close()` raised `IllegalStateChangeError`: a stop still ended `cancelled`, but a drain was recorded as a failure with a backoff (on a last attempt, `failed`). Now ffmpeg is killed and both readers are cancelled once (never a second cancel, which would cut a commit's unwinding short) and waited for, on cancellation, timeout or a reader's own error (which before left ffmpeg running). No schema, API or dependency change.
- 2026-12-25 (M22 T12b) — **Admin restyle, the Users tab's reset and email controls, and three job-row fields** (§2 "Job control", "The Admin Jobs tab as built", "The Admin page and Users tab as built"; §5b jobs rows). Server, no migration: `JobOut` gains `releasable` and `release_opens_at` (both from `queue.releasable` / `queue.release_opens_at`, the one copy of the rule) and `stop_requested_by_email`; `JobTypeOut.release_warning` is non-null for every type (the duplicate-run sentence; a `never` type's outside-Arc sentence first). The Jobs tab reads them and drops its own rule, its `/api/users` lookup and its 60 s constant; the paused-types chip moved from the Jobs tab to the Admin header (every tab, 60 s poll off the Jobs tab). Writer's calls, revertible: Email it is hidden (with a sentence), not disabled, while email is off — the spec's "only while configured"; Reset password is offered on the admin's own row too (the server allows it); Release is disabled until the type's policy has loaded, since its warning now comes only from the server.
- 2026-12-25 (M22 T9) — **Player chrome as built** (§5.4a "The player's chrome, as built"). Client only. The bottom block is `barRef` and slides by transform so every measurement stays put; the toasts, end card and fatal strip moved from fixed 108 px to the block's measured top; the episode arrows flank the centre transport inside the `Episodes` nav; the rendition and audio chips replace the "subs en, audio ja" suffix under the title; the speed menu is per playback (not stored); the countdown stops if playback resumes after the end.
- 2026-12-25 (M22 T9 fix round) — **The Next countdown runs only to a ready episode and never demands** (§5.4a, spec FR-S5): reaching zero is not a user-originated press, so a fetchable next episode gets Next with no countdown.
- 2026-12-25 (M22 T8) — **Show page restyled** (§3 "Show page"). Client only, no behaviour, request, route or accessible-name change: backdrop header card with the poster always beside the title, episode cards with state `Chip`s and `ProgressBar`s in a `Stagger`, `SideCard`s (on this device, on demand, next season), the release sheet portalled to `body`. Four test queries follow the new structure (the number column, the header layer replacing the 21:9 frame, the row's art holder).
- 2026-12-25 (M22 T7s; orchestrator's call on the owner's delegation for the redesign, revertible) — **`GET /api/home` answers `arriving`, `demand` and `keep`** (§5b `GET /api/home`; spec FR-W1, FR-A14, FR-A17). Additive and optional on `HomePage`, after the existing fields. New `services/catalog/arriving.py` (`arriving_for`, pure `order_arriving`, `ARRIVING_LIMIT` = 12); flags and counts reuse `open_demands`/`open_keeps`, progress reuses `episode_extras` (the arriving ids ride on the page's one lookup) and `PrepareState`. Read-only. No schema change, no new dependency.
- 2026-12-25 (M22 T7) — **Home rebuilt to the approved mock** (§3 "Home as built"; spec FR-W1 as amended). Client only, no new request or dependency. The next-episode hero with a cross-fading thumbnail strip replaces the season hero, which stays as the fallback when there is nothing to watch; Ready to watch becomes 2:3 posters; This week becomes the Airing this week list with availability chips only; the Arriving now panel reads `arriving`/`demand`/`keep` (optional, absent on an older server); Picked for you carries the season recommendations and then the rest of the run's picks. `useHome` polls every 30 s only while an arriving row is downloading or preparing. Writer's calls, revertible: no chip for an aired slot that is neither ready nor arriving; counts of 0 are left out; the strip moves to small thumbnails at the frame's top right below `xl`.
- 2026-12-25 (M22 T10) — **Keep one episode, client, as built** (§5.4d; spec FR-A17, FR-S9 item 10). Client only. A new `DownloadState` `fetching` rather than T0's `preparing` + `serverPhase: 'fetching'`, so the legacy `/offline` poll and re-ask cannot touch a keep record at all; `POST …/keep` is sent only by `DownloadManager.keep()` from the button's click; the record is read with `GET …/keep` every 20 s while visible and online, on nudges, sign-in and launch; a GET 404 ends it `unkept` without asking again; Stop waiting is `DELETE …/keep` and keeps the record if the server could not be told.
- 2026-12-25 (M22 T15) — **Consistency pass** (§3 "Client shell and design tokens (M22)"). Client only, no behaviour, request or route change. M15 alias tokens and their uses removed (PWA colour to the ground, icons regenerated); one page width, `--container-page` 1280 px from the mock (was 1180 px in the shell plus per-page caps); utilities stop setting `position`; one heading scale (`PAGE_TITLE`, `SECTION_TITLE`); `Chip` `title`, `PosterCard`/`LandscapeCard` `state`/`aria-label`/`art`, Home's cards on them; `Skeleton` `grid`; the season hero stops auto-rotating (only ‹ › and the dots) and is 4:5 under `sm`; menus opaque; deep-teal focus ring on light active pills; rail arrows jump under reduced motion; the jobs dialog's close is 44 px under a finger; the page named "Home" in its headings, as in the nav ("Watch Now" before).
- 2026-12-25 (M22 T16, Writer) — **The M22 end-to-end test** (§10). `tests/slow/test_m22_flow.py`, tests only. qBittorrent is stubbed at its HTTP boundary rather than real, following the M20 and M21 flows rather than the plan's "real qBittorrent in slow mode", so the file needs no container; the media are generated with `lavfi` rather than cloned from a library episode, so it runs on any machine with ffmpeg. The app in the email flow is built in a fixture: `create_app` → `setup_logging` removes the root logger's handlers, so an app made inside a test body silently drops `caplog`'s and a "no token in the logs" check made after it sees nothing.
