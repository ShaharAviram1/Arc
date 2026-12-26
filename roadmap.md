# Arc — Roadmap

> Living document. Tick items as they land; add or reorder as reality
> changes. Last updated: 2026-12-26 (M23 planned — native iPad/iPhone app in Swift/SwiftUI on private TestFlight, device sign-in, background downloads, AirPlay, new-episode push, a Home Screen widget; M22 deployed 2026-12-25). Before that, 2026-12-25 (M22 planned — redesign with motion, subtitles above the bar, account email, job control, keep one episode; M23, a native iPad/iPhone app, decided; M21 deployed 2026-11-04; production at arc.atomworks.dev).
> Companions: [spec.md](spec.md), [architecture.md](architecture.md),
> [CLAUDE.md](CLAUDE.md).

Legend: `[ ]` not started · `[~]` in progress · `[x]` done · `(FR-…)` spec
requirement it satisfies. Each milestone ends with a **Definition of done**
that must be verified before the next milestone starts.

---

## Phase 1 — Add a show, have it downloaded, watch it

### M0 — Repository skeleton and tooling
- [x] Monorepo layout per architecture.md §3 (`server/`, `client/`, `deploy/`)
- [x] `server/pyproject.toml` with FastAPI, SQLAlchemy 2 async, Alembic,
      pydantic-settings, anitopy, rapidfuzz, httpx, anthropic, argon2-cffi,
      cryptography, APScheduler; ruff + mypy config
- [x] `client/` Vite + React + TS + Tailwind + TanStack Query scaffold
- [x] `deploy/docker-compose.yml` (db, qbittorrent, api, worker, caddy),
      `Caddyfile`, `.env.example`
- [x] Config module (env → settings), logging setup, health endpoint
- [x] pytest + Vitest wired; CI script (`make test`) runs both
- [x] README: local run instructions
- **DoD (verified 2026-09-05 by orchestrator):** `docker compose up db qbittorrent` + `uvicorn` + `vite dev` serve a
  hello page behind auth-less `/api/health`; tests pass green on empty suite.

### M1 — Data model and migrations
- [x] SQLAlchemy models for every table in architecture.md §4
- [x] Alembic initial migration; `settings` seeded with defaults (N=2, G=7,
      D=21, 1080p, en subs, ja audio)
- [x] Job table + claim/run/retry loop in `worker.py` (SKIP LOCKED) with a
      handler registry and a no-op job to prove it
- [x] APScheduler inside worker with one heartbeat job
- **DoD (verified 2026-09-05 by orchestrator):** migration applies on a fresh DB; a job enqueued from the API is
  executed by the worker; unit tests for claim/retry semantics.

### M2 — Auth, users, invites
- [x] Argon2 password hashing, cookie sessions, CSRF/origin check
- [x] Endpoints: login, logout, me, create invite (admin), accept invite
- [x] First-admin bootstrap via env (`BOOTSTRAP_ADMIN_EMAIL/PASSWORD`)
- [x] Client: Login page, Accept-invite page, auth context, route guard
- **DoD (verified 2026-09-05 by orchestrator, in-browser):** admin can invite a user by link; invitee sets a password and logs
  in; all `/api/*` except auth routes return 401 without a session. Tests
  cover token single-use and expiry. (spec §2, §7 security)

### M3 — AniList catalogue and list states
- [x] AniList GraphQL client with retry + rate limiting
- [x] Anime cache upsert (titles, synonyms, relations, airing, cover)
- [x] Search endpoint + Search page (FR-C1)
- [x] List endpoints: set status/score, get my list (FR-C2, FR-W2)
- [x] Show page: cover, synopsis, status/score controls, episode list
      (states rendered but mostly `not_wanted` for now)
- [x] Scheduled catalogue refresh (daily + pre-air) (FR-C5)
- **DoD (verified 2026-09-06 by orchestrator: fixture run in-browser, then live AniList after it returned):** user searches "Frieren", adds it as watching, sees the show page
  with correct episode count and air dates.
- [x] Re-capture AniList fixtures with `scripts/capture_anilist.py` and re-run
      the live DoD once the AniList API is back (done 2026-09-06 evening when
      it returned; live capture revealed the episode 1–4 premiere-block gap).

### M3b — Catalogue fallback and internal ids
- [x] Schema: `anime.id` internal identity; `anilist_id` and `mal_id` nullable
      unique; `detail_source`/`summary_source` markers; `episodes.air_at_estimated`
      flag. Migrations squashed into one fresh initial revision (nothing has
      shipped).
- [x] `CatalogSource` interface with `AniListSource` and `MalSource` (MAL API
      v2, `X-MAL-CLIENT-ID` reads): search, by-anilist-id, by-mal-id, season.
- [x] `CatalogService`: primary AniList, fallback MAL on connection error,
      timeout, 5xx or AniList's "disabled" 403; circuit breaker so an outage
      does not cost a timeout per request; results record their source.
- [x] MAL-sourced episodes with air dates synthesised from `start_date` +
      broadcast weekday/time (JST), flagged estimated; AniList overwrites.
- [x] Reconciliation job: rows with `mal_id` but no `anilist_id` looked up on
      AniList by MAL id when it is healthy; uniqueness on `mal_id` prevents
      duplicates across sources.
- [x] Season pre-cache job (daily) so the schedule works offline (FR-C7).
- [x] Admin `GET /api/catalog/status` (source health, breaker state).
- [x] Client: ids opaque; "catalogue via MAL" notice and "estimated" air-date
      badge; clearer error when both sources are down.
- [x] Owner: MAL API client id (reused from the AnimeTrack app) set in `.env`
      (2026-09-06); verified live against `api.myanimelist.net`.
- **DoD (verified 2026-09-06 by orchestrator in-browser against the real MAL and AniList APIs):** with AniList blocked (pointed at a dead URL), search "frieren" via
  MAL still returns results, adding it creates episodes with estimated dates,
  the show page renders with the MAL notice; re-enabling AniList and running
  reconciliation attaches the AniList id and replaces the dates.

### M4 — Schedule and "behind on"
- [x] AniList seasonal + airing schedule fetch, per-episode `air_at`
- [x] Schedule endpoint (season, weekday grouping, user tz) + Schedule page
      with prev/next season and add-to-list actions (FR-C3)
- [x] Behind-by computation per followed show (FR-C4)
- [x] Home page v1: Behind on + New this week (FR-W1, partial)
- **DoD (verified 2026-09-06 by orchestrator in-browser with a live timezone change; frozen-clock behind tests in the suite):** schedule renders current season by weekday in the user's timezone;
  followed shows highlighted; behind count correct in tests with a frozen
  clock.

### M5 — Filename parser and matcher
- [x] Corpus `tests/fixtures/release_names.txt` (≥ 200 real names)
- [x] Parser wrapper over anitopy with normalisation (FR-L2)
- [x] Matcher: candidate generation (prior, local cache, AniList search),
      scoring, confidence thresholds (FR-L3, FR-L4)
- [x] Ingest job: watch `/data/downloads` and a manual-drop dir, ffprobe,
      create `media_files`, run match (FR-L1)
- [x] Review queue endpoints (list, confirm, set manually, ignore) — API only
      in phase 1 (FR-L6); sidebar shows a pending-review count (the per-show
      badge is deferred to the M13 review UI since unmatched files have no
      show yet)
- **DoD (verified 2026-09-06 by orchestrator: corpus 235 names at 100 %, matcher precision 100 % / recall 90.8 %; live drop of a real MKV + two edge files):** parser + matcher pass the corpus at agreed precision; files
  dropped into the manual dir get matched or land in review; nothing is
  auto-linked below threshold.

### M6 — Acquisition (wants → Nyaa → qBittorrent)
- [x] `compute_wants` (window N, aired-only, merge across users, drop on
      dropped/completed) (FR-A1, FR-A2, FR-W4)
- [x] Nyaa RSS client: query builder, parse, filter by parser, rank by rules
      from `settings` with per-show overrides (FR-A3, FR-A4)
- [x] qBittorrent Web API client: add, info, delete (FR-A5)
- [x] `search_release`, `poll_qbit` jobs; retry/backoff and `unavailable`
      (FR-A6)
- [x] Episode state machine + transitions logged (spec §6)
- [x] Show page: per-episode acquisition status with download % (FR-A7)
- **DoD (verified 2026-09-06 by orchestrator: one real episode found on Nyaa, downloaded via qBittorrent, ingested and auto-linked with the prior; show page shows the release):** adding an airing show as watching results in the next aired
  episode being found on Nyaa, downloaded by qBittorrent, and ingested, with
  no manual step. Tests cover window logic and ranking with fixtures;
  Nyaa/qBit mocked.

### M7 — Transcode pipeline
- [x] ffprobe stream analysis; subtitle/audio track selection (FR-P2)
- [x] Font extraction from MKV attachments into a per-job fonts dir
- [x] ffmpeg HLS fMP4 transcode with burned-in subs, progress parsing,
      concurrency cap (FR-P1, FR-P3)
- [x] `renditions` row, `ready`/`failed` states, retries, priority by user
      proximity (FR-P4)
- [x] Slow test on a 5 s fixture; unit tests on plan building
- **DoD (verified 2026-09-06 by orchestrator: real 1080p episode encoded in 4 min, 237 fMP4 segments, subtitle burn-in confirmed by eye on an extracted frame; failure path and 2-encode cap covered by tests and a live bogus-file run):** a matched MKV becomes a playable HLS rendition with subtitles
  visible; failures surface with stderr tail; two transcodes run in parallel
  at most (configurable).

### M8 — Streaming and player
- [x] Authenticated `/media/{episode}/index.m3u8` + segments, playlist URL
      rewriting, range support (FR-S1)
- [x] Client Player page with hls.js (native on Safari), resume, keyboard
      shortcuts, next-episode prompt (FR-S2, FR-S5, FR-S6)
- [x] Progress reporter (10 s, pause/seek/unload) + `/progress` endpoint
      (FR-S3)
- [x] Completion at 90 % → watch_progress.completed, list progress advance
      (FR-S4); manual "mark watched" (FR-W3)
- [x] Home page complete: Continue watching (FR-W1)
- **DoD (verified 2026-09-07 by orchestrator in Chrome on the real M6/M7 episode: played with burned-in subs, seek reported, left and resumed at 5:14, 91 % completion raised list progress to 11, overlay offered/declined the next episode, continue-watching and behind cleared):** end-to-end: add show → auto download → ready → play in browser →
  close → reopen resumes → finish → next episode is offered and progress
  advanced.

### M9 — MyAnimeList sync
- [x] Owner prerequisites: `MAL_CLIENT_SECRET` in `.env` (from the Cloudflare
      worker secrets of the old AnimeTrack app or the MAL app config page;
      leave empty only if the app is registered as public) and
      `http://localhost:8000/api/mal/callback` registered as a redirect URL on
      the MAL app (production adds `<PUBLIC_URL origin>/api/mal/callback`).
      `FERNET_KEY` set (dev key generated 2026-09-07; production needs its
      own, set once before anyone links).
- [x] MAL OAuth PKCE flow, encrypted token storage, refresh (FR-M1)
- [x] Import on link + scheduled re-import with conflict rule (FR-M2, FR-M3)
- [x] `mal_push` with write log, dirty flags, idempotent retries, never
      lowering progress automatically (FR-M4, FR-M6, FR-M7)
- [x] Revert endpoint (FR-M5)
- [x] Client: MAL link page, sync log with revert, sync-failure badge on show
- [x] Table-driven tests proving "no write without a user event"
- **DoD (verified 2026-09-08 by orchestrator LIVE on the owner's MAL account: OAuth consent → import of 783 entries; manual create, watch-driven progress advance, revert and removal each landed on MAL within seconds and the list ended unchanged; re-link through consent repeated per the owner's rule):** watching an episode to the end updates MAL progress within a
  minute; changing status in MAL shows up in Arc after re-import; log lists
  every write; revert works.

### M10 — Retention
- [x] `retention_sweep` with G, and stale-want drop with D (FR-T1, FR-T2)
- [x] Delete source + rendition + qBit torrent; reset state; re-acquire on
      demand (FR-T3)
- [x] Frozen-clock tests
- **DoD (verified 2026-09-08 by orchestrator: frozen-clock rule matrix in the suite; live sweep on a scratch episode deleted rendition, source, rows and reset state while the real episode stayed byte-identical; re-acquire proven at service level since acquisition is paused in dev):** files disappear on schedule and only then; a re-watch request
  re-acquires.

### M11 — Phase 1 hardening and deploy
- [x] Structured logging, job duration metrics, error surfaces in UI
      (shared `ErrorState` with retry on every page; progress-save banner
      after 3 consecutive failures)
- [x] Rate limiting on login (M2); security review of media routes (M8)
- [~] Responsive pass on Home and Player for phone → moved to M15 (UI
      overhaul) by owner decision
- [x] Hosting decided 2026-09-08: Hetzner CX33 + 250 GB volume, own project,
      seeding off, qBittorrent behind gluetun — **revised 2026-09-09 to a
      CPX22 + 100 GB volume** when the CX line went out of stock, which is what
      shipped (see spec §9 / architecture §8)
- [x] Production Compose hardened: healthchecks (incl. worker heartbeat),
      restart policies, log rotation, backup service + restore, client baked
      into the Caddy image, security headers, startup config check, VPN
      profiles, seeding policy
- [x] Deployed 2026-09-09 to `https://arc.atomworks.dev` (Hetzner CPX22 +
      100 GB volume, Mullvad WireGuard via gluetun, Caddy TLS). Verified in
      production by the orchestrator: health with 0 config warnings, VPN exit
      IP ≠ host IP, one full loop (want → Nyaa → download → match →
      transcode → HLS playback in Chrome with progress saved; torrent stopped
      at 100 % with 0 upload), MAL link over the production callback and a
      783-row import with acquisition paused. Invite path checked from the
      CLI; the professor's own invite is issued at the end of development
      (owner decision).
- [x] README: deploy + operations (`deploy/README.md` runbook)
- [x] Seed/demo path: `python -m arc.cli {status,invite,warm-catalogue,demo-list}`
- **DoD:** the site is reachable over HTTPS, the professor can log in via an
  invite, and one full loop works in production.

**Phase 1 exit:** all M0–M11 DoDs verified by the orchestrator (see
CLAUDE.md).

---

## Phase 2 — Recommendations, review, admin, UI overhaul, polish

### M12 — Recommendations
- [x] Candidate pool builder (FR-R2): season by popularity, genre matches by
      score, relations; excludes list entries except planned, recaps and
      specials, and franchise continuations; ≤ 40; bounded catalogue fetches
- [x] Model call behind a provider chain (FR-R7): Gemini free-tier models in
      rotation with a daily-quota cooldown, OpenRouter (`openai/gpt-5-mini`)
      as paid fallback, Anthropic selectable (`claude-opus-5`, adaptive
      thinking, `output_config.format`, streaming, server-side fallbacks,
      refusal handling). JSON-schema output, picks re-validated server-side
      (FR-R3, FR-R4)
- [x] `rec_runs` persistence, rate limit 10/day counted from the table (FR-R5)
- [x] Recommendations page: mood prompt (pre-filled from the last run, one
      button), picks with argued cases, add-to-planned, "New in your
      franchises" continuations (FR-R6), admin-only model-chain line (FR-R1)
- [x] Prompt eval: six fixture histories incl. a 40-candidate pool, offline
      property checks; a `live` marker test against the real provider
- **DoD:** a vague prompt returns 3–5 grounded picks in under 30 s; picks
  never include shows already on the list (except planned).
  Verified by the orchestrator 2026-09-10 on the owner's real list (578
  entries): Gemini 3.5 Flash answered in 2.7–15 s with 3 in-pool,
  history-grounded picks; the chain rotated past a spent model live; the
  OpenRouter leg answered on GPT-5 mini; browser run showed picks,
  continuations, add-to-planned and the admin line.

### M13 — Match review UI and LLM suggestions
- [x] Review page: pending/ignored/auto-linked tabs, parsed chips and
      confidence, ranked candidates, search-other-title, manual episode
      number, ignore/reopen (FR-L6)
- [x] `llm_suggest_match` job on the M12 provider chain (generalised to any
      JSON-schema answer); suggestion stored on the file, shown with model
      and confidence, never auto-applied; on-demand ask; toggle via
      `LLM_MATCH_SUGGESTIONS` (FR-L5)
- **DoD:** an unsure file can be resolved in the UI in under a minute; the
  LLM suggestion is present when enabled and clearly marked as a suggestion.
  Verified by the orchestrator 2026-09-10 in dev: an ambiguously named copy
  of a real episode was ingested, scored 0.84 (< 0.85), queued for review
  with a Gemini suggestion 13 s later, and confirmed from the page in one
  click (linked to the right episode). The suggestion itself picked the
  wrong season with "high" confidence — the reason FR-L5 says shown, never
  applied.

### M14 — Admin panel
- [x] Users & invites management, deactivate/reactivate, role change,
      one-time invite links (FR-D1)
- [x] Rules editor: groups, resolutions, N, G, D, languages, pause — validated
      `GET/PUT /api/settings`, defaults shown, reset per field; per-show
      overrides listed read-only (editor in M16) (FR-D2)
- [x] Jobs view with filters, summary and worker heartbeat, retry/cancel;
      qBittorrent status; disk usage and retained bytes; retention preview,
      sweep now, per-episode delete/re-fetch (FR-D3, FR-T4)
- [x] Global review queue (FR-D4): the M13 Review page is already global;
      Admin shows the pending count and links to it
- **DoD:** every admin-configurable value in spec is editable without
  touching env or DB. Verified by the orchestrator 2026-09-10 in dev: all five
  tabs render live data; a rule saved from the page landed in `settings`
  (logged old→new with the admin id) and was reverted the same way; Retry on
  a failed job put it back through the worker.

### M15 — UI overhaul
- [x] Design brief written 2026-09-10 (`design/m15-brief.md`): owner
      decisions (quiet cinema, dark only, phone bottom tab bar, designer
      proposes accent and mark), tokens, components, every screen and state,
      accessibility, deliverables; before-screenshots in `notes/design/before/`.
      The design pass itself runs in Claude Design; implementation follows
      from its output.
- [x] Design received 2026-09-11 (`design/arc-design/`, Apple TV grammar) and
      implemented the same day: tokens + toolbar/avatar-menu/phone tab bar
      shell + `components/ui` primitives; catalogue key art, credits and
      episode stills (server); Watch Now, Browse (with the Recommendations
      button), new My List, Show (hero, episode rows, franchise rail, credits)
      and the custom Player; Schedule, Recs, Review, MAL, Admin, Login, Invite
      restyled from the earlier prototype's structure. Favicon from the new
      mark. Before/after screenshots in `notes/design/{before,after}/`.
- [x] Owner remark rounds 2026-09-11: Schedule in the toolbar; Home hero =
      season recommendations (banner-first, poster-hero fallback, no upscaled
      posters); Continue watching shelf incl. rewatches (server rule); player
      controls regrouped (⟲10 · play · ⟳10 | prev · next · watched | fullscreen),
      translucent low bar so burned subtitles stay visible, 1.5 s auto-hide,
      double-tap fullscreen; local-first catalogue search; encoder defaults
      fast/CRF 19/tune animation (owner: keep and monitor); logo links home.
- [ ] Owner sign-off remarks on navigation and Watch Now (2026-09-11),
      implemented and awaiting the orchestrator's own validation: Schedule
      joins the toolbar nav and the top of the phone "More" sheet (four tabs
      unchanged); Watch Now's hero becomes a cycling set of season
      recommendations (at most two of the latest run's in-season picks, then
      unfollowed season shows ranked by overlap with the viewer's top-3
      genres and then by popularity — never filtered by genre, so a season
      cached without genres is still offered — cap 6, hidden when empty,
      "Add to list" → planned and "Details"); Continue watching
      becomes the first shelf and "Up Next" narrows to ready-but-unstarted
      episodes as "Ready to watch". No server or API change.
- 2026-12-25 (owner): the four open design items — the design pass over
  every page, the layout and navigation rework (phone navigation and
  logout, page shell, matching player chrome), the per-page review with
  before/after screenshots, and "keep every behaviour and test green" —
  moved into **M22** (the redesign, T1a–T15), whose DoD now carries them.
  M22 relaxes "no API changes" by one additive field set on `GET
  /api/home`. Their text as it stood:
  - "Design pass over every page once all of them exist (after M14):
    visual language (type scale, spacing, colour tokens, cover/poster
    treatment, badges, empty and loading states), consistent components
    (cards, tables, controls, toasts), and a coherent dark theme with a
    light variant if cheap."
  - "Layout: sidebar/nav rework incl. phone navigation and logout (the
    current sidebar is hidden on phone widths), a proper page shell, and
    player chrome that matches."
  - "Home, Schedule, Search, Show, Player, MAL, Recommendations, Review,
    Admin each reviewed against the design; screenshots before/after in
    `notes/` or a design canvas."
  - "Keep every behaviour and test green; no API changes; component
    changes covered by the existing RTL tests."
- [x] Owner sign-off 2026-09-12 after three remark rounds (all pages checked
      in Chrome by the owner and the orchestrator; full suite green: 2567
      server / 523 client). Encoder stays faithful: no denoise (owner).
- **DoD:** the owner signs off on each page in the browser; no functional
  regressions (full suite green); phone layout usable for Home and Player
  (spec §5).

### M15.5 — Catalogue resilience: offline database + TMDB (approved 2026-09-11)
Why: AniList suspends its third-party API during instability (this week: three
days of 403 "temporarily disabled"), which broke search, drifted fixtures,
degraded art through the MAL fallback and starved the redesign of key art.
- [x] Weekly import job of the manami `anime-offline-database` (≈ 40k shows;
      titles, synonyms, type, season, episodes, picture, cross-ids for
      AniList/MAL/Kitsu/AniDB) and Fribb's `anime-lists` id map (adds TMDB
      series + season, TVDB, IMDb) into two tables; replace-on-import,
      versioned by release tag; `arc.cli import-catalogue` for a manual run
- [x] Search and filename matching consult the offline tables first
      (titles + synonyms, all sources), then live AniList, then MAL; internal
      ids attached via the cross-id map so the same show never gets two rows
- [x] Season lists and "what airs this season" seeded from the offline
      database when both live sources are unavailable (air times still come
      from MAL broadcast slots)
- [x] TMDB enrichment (`TMDB_API_KEY`): nightly job fills missing
      `banner_url` (backdrop), `cover_large_url` (poster), episode
      `still_url`/`title`, and `credits` for followed shows via the id map;
      never overwrites AniList-provided values (cache rule 3); attribution in
      the UI footer as TMDB's terms require
- [x] Config check warning for a missing key; the stale-import flag (> 14 days)
      lives on `GET /api/catalogue/offline` and the admin Storage tab, which
      shows the import version and age (needs the database, so not in the
      env check)
- [x] Re-capture AniList fixtures when the API is back (done 2026-09-12 once
      AniList's burst limit cooled; the fresh staff list exposed the keyword
      credit matcher — "Action Director" read as Director, "Original Story"
      unrecognised — now replaced by whole-role matching in
      `anilist/extras.py`). The offline-db fixture slices have their own
      `scripts/capture_offline.py`
- **DoD:** with AniList and MAL both blocked in a test, search for a known
  title, adding it to a list, the season page and the Show page (with art
  from TMDB) all work; the weekly import runs in production and the Show
  page of a followed show without AniList art shows a TMDB backdrop and
  stills.
- Verified 2026-09-12 (orchestrator): full suite 2765 server / 530 client,
  lint clean. Dev stack run with `ANILIST_URL` and `MAL_API_URL` pointed at a
  dead port: search "jobless reincarnation" answered 200 with cached + offline
  rows ("via offline catalogue" caveat), the offline hit was added to a list
  (`PUT /api/list/1504` → 200), the Schedule rendered, Frieren's Show page
  showed TMDB episode stills and titles (28/28 filled by the enrichment job;
  AniList banner and credits untouched), Home footer carries the TMDB
  attribution, Admin → Storage shows both imports (manami 2026-27, 41,537
  rows; Fribb 32,281 rows) with age and next run. Real import: 37 s first
  run, 2.4 s unchanged. Weekly job scheduled Mondays 03:30 UTC; TMDB sweep
  nightly 04:10 UTC. Production run of the import: pending deploy.
- Owner decisions 2026-09-12: offline-sourced records carry a quiet "via
  offline catalogue" caveat; AniList-sourced records stay unlabelled.
- Owner remarks 2026-09-12, all landed and verified before the deploy: airing
  sanity rule (a finished show has no future episodes; out-of-order dates are
  marked estimated), interactive AniList calls no longer wait out a 429, TMDB
  art for current/next-season shows and the hero (68 Summer 2026 backdrops on
  dev), episode cards never crop a wide banner (still → 16:9 banner → framed
  poster), shows being watched qualify for stills, credit roles matched whole,
  httpx logger at WARNING so the TMDB key never lands in a log.

### M16 — Quality and finish
Scope set with the owner 2026-09-12: the demo account and the "How Arc
works" framing move in from the demo checklist and show **only on the demo
account**; the failure banner shows a user **their own** failures only; the
owner uses the site daily for a few days first so the kinks surface before
the finish work (bugs found that way are fixed inside M16).
- [x] Failure banner on Watch Now: a user's own failed downloads, transcodes
      and MAL writes, dismissable per failure, linking to the episode or job
      (admins see the same view of their own; the Admin jobs tab stays the
      global view) — email/push remain out of scope.
      Built 2026-09-18 (FR-W6, architecture §5.4b). The rule is one pure
      query function, `arc/services/catalog/failures.py::failures_for_user`:
      every episode the caller holds a **live** want on (samples included,
      FR-T2-dropped wants excluded) whose state is `failed` — reason = the
      tail of the latest transcode job's `error_tail`/`last_error`, trimmed
      to 160 chars through `trim_middle` — or `unavailable` — reason = the
      episode's own FR-A6 reason plus "Arc retries daily", or "no release
      found; Arc retries daily" where it kept none — plus the caller's own
      `mal_write_log` rows with status `failed` (newest 10, with the field and
      the old → new value), sorted newest first across both kinds and capped
      at 20. Two queries, and the transcode lookup only when something came
      back `failed`, so the home page's "jobs is read twice" expectation still
      holds. Served as `failures` on `GET /api/home` (no new endpoint, so
      §5.9's SSE invalidation carries it) and **no schema change**. The client
      is `FailureBanner` in `client/src/pages/Home.tsx`: a quiet strip above
      the hero and below the demo strip, one row per failure (leading label ·
      show and episode · reason · a link to the show page or the sync log ·
      ✕), three rows and then "+N more". Small call, as agreed in the task:
      dismissal is per failure and per account in `localStorage`
      (`arc:failure-dismissed:<user id>:<failure key>`, every access wrapped),
      never a server round trip; keys the server no longer reports are pruned
      on mount, and a failure's key carries its state and `state_changed_at`
      so FR-A6's daily retry reappears after yesterday's dismissal. An admin
      sees only their own; nothing global, and the Admin jobs tab is untouched.
      Tests: server 3440 (26 new in `tests/test_failures.py`), client 703 (7
      new in `Home.test.tsx`); `make lint` clean. Verified 2026-09-18 (orchestrator): 98 failure/home API tests, 704
      client tests, lint clean; on dev a seeded unavailable episode and a failed
      MAL write rendered as two rows with the right links, one dismissal survived
      a reload, and the dismissal key was pruned once the failure was gone — the
      last after a one-line fix by the orchestrator (the banner now mounts even
      with nothing to show, so pruning runs on a good day too; test added)
- [x] Demo account seeded by `arc.cli demo-list` (plausible list, a few ready
      episodes, a recommendation run) so every page has content without a MAL
      link; a "How Arc works" page with the pipeline diagram and one sentence
      per external service (AniList, MAL, TMDB, offline catalogue, Nyaa,
      qBittorrent, the LLM) — both visible only when the demo account is
      signed in.
      Built 2026-09-18 (FR-D5, owner decisions of the same date):
      `users.is_demo` (revision `b63c05a9f1d2`, NOT NULL DEFAULT false) on
      `UserOut` and on the admin `PATCH /api/users/{id}`, with a Demo column
      and a Make demo / Clear demo control in the admin Users tab;
      `arc.cli demo-list` gained `--status`, `--progress` and `--demo` (one
      status group and one progress per invocation, all of it through
      `set_list_entry` so wants, FR-A9 activation and the MAL rules are the
      endpoint's) and a new `arc.cli recs --user-email` produces one
      recommendation run through the same service `POST /api/recs/runs` uses;
      `client/src/pages/HowArcWorks.tsx` on `/how-arc-works` (eight-step
      pipeline in CSS, eight services, three rules, four places to look), a
      fourth nav entry in the toolbar and the phone sheet for `is_demo`
      accounts only, and a dismissable one-line strip above Watch Now's hero
      for the same. The route itself is open to any session so a shared link
      opens. Tests: server 3408 (CLI seeding/flag/idempotence/no-MAL-write, the
      `recs` command, `is_demo` on `/api/auth/me` and the admin PATCH), client
      696.. Verified 2026-09-18 (orchestrator): server 3408 / client 696 / lint clean;
      dev migrated to b63c05a9f1d2; in Chrome the nav entry, the Watch Now strip
      and the page appear for a flagged account and vanish when the flag is
      cleared, the Admin Make demo / Clear demo toggle round-trips, and the
      page's claims were checked against architecture §5.3a; the pipeline strip
      was changed to a four-column grid by the orchestrator. Seeding on
      production is a separate step after the deploy
- [ ] Kinks from the owner's daily use (tracked here as they come in)
  - [x] "Try episode 1" sample want (FR-A8) — one explicit exception to
        FR-A1, decided by the owner 2026-09-12. Verified 2026-09-13
        (orchestrator): server 2868 / client 550 green, lint clean; on dev
        the button appeared on an unlisted show, the press wrote one
        `sample` want and no list entry or MAL log row, a rolled-back
        `compute_wants` with the pause cleared moved the episode to
        `wanted` and queued its search, and Cancel dropped the row
        ("sample cancelled") and restored the button. Review fix: a sample
        on a show listed as completed/dropped/on hold is shelved once the
        user has watched it, so it cannot pin the file forever. Owner remarks
        2026-09-13, landed and re-verified in the browser: the control is one
        toggle pill ("Try episode N" → "✓ Episode N requested", hover "Cancel
        request", `aria-pressed`) and the routes move the episode themselves
        through the reconciler's shared `start_search`/`release_if_unwanted`
        helpers, so the row reads "Wanted" the moment it is pressed (also
        while acquisition is paused) and "Not fetched" again on cancel.
  - [x] Sample request queues the show's TMDB enrichment so stills arrive with
        the episode. Verified 2026-09-13 (orchestrator): on dev, pressing
        "Try episode 1" on The Villager of Level 999 queued one full
        `tmdb_enrich:148` job and all 12 stills were filled within seconds,
        without opening Watch Now; a show with complete art queues nothing
        (tests)
  - [x] Production acquisition resumed 2026-09-13 after the MAL-import
        pause (Admin → Acquisition), so wanted shows download again
  - [x] Nyaa query builder asks by the title's head before a subtitle (FR-A4),
        unless the entry has a PREQUEL relation (a bare-head release is most
        likely the first season and an unmarked sequel cannot be told apart by
        season agreement). Verified 2026-09-13 (orchestrator): 443 acquisition,
        parser and matcher tests green incl. the corpus at 100 %; live on dev
        the Rakudai Kenja no Gakuin Musou sample went from 0 results on three
        full-title queries to 9 results on the head query, 7 kept, SubsPlease
        1080p chosen and downloading
  - [x] Batch releases (episode ranges incl. `~`/`〜`/`E01-E12`, and `BATCH`/
        `Season Pack` markers; `Complete` only without a single episode
        number) are classified as batches and never picked (FR-A4). Found
        2026-09-12 when production pulled `Dagashi Kashi 2 - 01 ~ 12` as
        episode 1 and transcoded all twelve. Verified 2026-09-13
        (orchestrator): corpus 247/247 on episode+kind and title key, 561
        parser/filter/matcher/ingest tests green, Reviewer's should-fixes
        (wave dash, year pairs, `01 - 100 Poems`) landed; the seven
        production names all parse as batch and the files inside a batch
        directory still parse as episodes
  - [x] Home/Show hero showed the blurred-poster fallback for shows that have
        a proper TMDB backdrop (owner, 2026-09-13): the banner's aspect probe
        rendered a `loading="lazy"` image inside a 0×0 box, which Chrome never
        fetches, so the aspect stayed unknown and the wash stayed for good
        unless another card had cached the banner. `AspectProbe` now loads
        eagerly; regression assertion in `ui.test.tsx`. Verified on dev
        (orchestrator): the probe reports 1280×720 and the hero fills with the
        backdrop; 550 client tests green
  - [x] `backdrop_url` (TMDB only) preferred by heroes and cards over the
        AniList banner strip; AniList refreshes cannot clobber it; a missing
        backdrop counts as a hole for the sweep and the on-demand paths, and
        none of those queue anything without a `TMDB_API_KEY`. Verified
        2026-09-13 (orchestrator): migration `0aa6beaab5ed` applied on dev;
        after a worker restart the sweep filled 59 of 69 Summer 2026 shows
        and all six Watch Now hero slides render a backdrop (Tanya S2,
        Villager of Level 999 and Magilumiere S2 were washed before); 341
        server tests on the touched modules and 556 client tests green
  - [x] Stalled torrents are removed and the episode retried on the FR-A6
        schedule; a release is never chosen twice; 0-seeder releases are
        rejected — verified
  - [x] Downloads nobody wants any more are cancelled; qBittorrent queue
        policy applied by Arc — verified
        (both verified 2026-09-13 by the orchestrator: Reviewer's three
        blockers fixed — stall clock is qBittorrent's `time_active`, dead
        swarm judged on tracker scrape figures only, a decided torrent row
        never drags a retried episode back — 972 acquisition/retention/
        jobs tests green, lint clean; live proof waits for the deploy)
  - [x] Dormant imports (FR-A9): an imported entry fetches nothing until
        touched in Arc (status, any progress report, revert), airing shows
        excepted; Try samples a dormant entry without activating it; Show
        page note + "Fetch this show"; Admin shows the dormant count.
        Verified 2026-09-13 (orchestrator): migration `3b7c41e9d2af` on dev
        leaves 222 of the admin's 784 imported entries dormant (the
        production shape), Admin → Acquisition shows "Dormant imports 222",
        a dormant show's page shows the note and the button; 680 server /
        569 client tests green after the Reviewer's four should-fixes
  - [x] Storage guard (FR-T6): `min_free_gb` (default 10) in the Rules
        editor as "Free space floor"; below it acquisition reconciles but
        starts no search, searches requeue, ingest/transcode/playback go on;
        Admin pill reads "held". Verified 2026-09-13 (orchestrator): setting
        seeded and visible on dev, rule matrix and hold tests in the same
        green run; the held state cannot be shown live on a disk with 150 GB
        free, so it rests on the tests
  - [x] Per-user slot cap K (FR-A10): `slot_cap_k` (default 5, 0 = unlimited)
        in the Rules editor; occupants keep their slot, free slots go airing
        first then most recently updated, a waiting show's rows are left
        alone except a want the user has watched past; `unavailable`/`failed`
        hold no slot; the Show page says why a show waits (slot, paused,
        held); Admin shows "N waiting · cap K". Verified 2026-09-13
        (orchestrator): Reviewer's two blockers fixed (a stale-dropped want
        of a waiting show is no longer deleted; unfindable shows cannot
        freeze a list); final tree green — server 3142, client 576, lint
        clean; seed migration `7c1d5b3ae4f2` applied on dev
  - [x] Shelves scroll for mouse users: drag-to-scroll (mouse only, 6 px
        threshold, click suppressed after a drag, snap restored on release)
        and hover edge arrows (glass chevrons, hidden at the ends and on
        touch, one viewport per press). Verified 2026-09-13 (orchestrator)
        in Chrome on dev: the arrow moved the Catch up shelf one viewport
        per click; the first real drag did nothing because the tiles are
        links wrapping images and the native HTML5 drag cancelled the
        pointer gesture — fixed with one `dragstart` handler on the strip;
        a real drag then moved it 588 px, snapped, without following the
        link; 583 client tests, lint clean
  - [x] Deployed 2026-09-13 as "M16 package 1" (commit `a02e4da`): five
        migrations ran on the host (head `7c1d5b3ae4f2`); production then
        reset "everything except accounts" at the owner's request —
        torrents, files, wants, lists, progress, MAL link, write log,
        recommendations and jobs wiped; users, invites, sessions, settings
        and the catalogue kept. Verified by the orchestrator: health 200
        with 0 config warnings, qBittorrent holding no torrents with the
        queue policy applied (8/12, slow torrents not counted), Admin →
        Acquisition all zeros, 93 GB free. The owner re-links MAL and
        re-imports; imported entries start dormant (FR-A9)
  - [x] Show page crashed ("null is not an object (evaluating 'e.state')")
        after a status change on production (owner, 2026-09-13, Safari):
        the list PUT answers `mal_sync: null` (only the show page computes
        it) and the cache patch handed that null to the MAL indicator, which
        guarded `undefined` only. The patch now keeps the page's own fields
        when the PUT lacks them and the indicator tolerates null; two
        regression tests. Verified 2026-09-13 (orchestrator): 119 tests in
        the two touched files, lint clean
  - [x] Hero shows a known backdrop immediately (TMDB backdrops are 16:9,
        no probe), pre-measures every slide's shape once into a shared cache
        and preloads the next slide, so no wash flash on rotation; the Show
        hero and the 16:9 cards use the same rule. Owner saw translucent
        posters flashing on production in Safari. Verified 2026-09-13
        (orchestrator) in Chrome on dev: all six Watch Now slides paint their
        backdrop on the first frame with zero probe elements and the image
        already complete; 598 client tests, lint clean. Shipped as the
        M16 package 1 hotfix (`53b154e`) with the show-page crash fix
  - **Batch 2 (owner, 2026-09-13, after the package-1 deploy) — to triage
    together before building:**
  - [x] Episode stills missing on some Show pages. First reading: stills
        come only from the TMDB enrichment, which reaches a show when it is
        "watched" (list/progress/ready episode) or when Watch Now's shelves
        or a sample press queue it; a Show page opened for an untouched or
        unmapped show never asks. `GET /api/anime/{id}` now queues
        `enqueue_show_enrichment` behind the same three gates (key, id map,
        a hole left to fill) in the commit it already makes, and answers
        `tmdb_mapped`; the client polls the detail every 5 s for 30 s while a
        mapped show has an aired still-less episode, never polls an unmapped
        one, and the episode list carries one muted "No episode pictures for
        this show" where `tmdb_mapped` is false or `/api/health` reports no
        key. Verified 2026-09-13 (orchestrator): 232 catalogue/TMDB/home/sample
        tests and 620 client tests green, lint clean; on dev, opening
        Victoria of Many Faces (mapped, 0 stills) queued one `tmdb_enrich`,
        all 9 stills landed, and the page picked them up through its short
        poll within 15 s with no reload
  - [x] Nyaa queries also ask in the `SxxEyy` form (One-Room TA on production
        found nothing under "- 01") — `queries()` gains
        `<season-stripped base> S<kk>E<nn>` for both titles, third and fourth
        in the order, and `MAX_QUERIES` rises 6 → 8; the parser already read
        the ToonsHub singles as episodes of season 1 and both Nyaa batches as
        batches, and the four production names joined the corpus (251 names,
        100 % on episode+kind and title_key). 470 tests on the four touched
        modules green, lint clean. Verified 2026-09-14 (orchestrator): One-Room TA now asks
        `One-Room TA S01E01` (the ToonsHub naming Nyaa actually carries);
        parser reads the ToonsHub singles and rejects both batches; 581
        query/parser/corpus/matcher tests green, corpus 251/251
  - [x] Per-episode watched state on the Show page (FR-W5): `EpisodeOut`
        derives `watched` from the list progress as well as Arc's own
        completion rows, and carries `watched_source`, which doubles as "is
        this a button?" — `arc` at or above the list's progress offers
        "Unwatch" (one control, reading "✓ Watched" until hover), and
        `progress` below it is a non-actionable "Watched" with the tooltip
        "Unwatch from the latest watched episode down". The Player toggle
        follows the same field. Verified 2026-09-13 (orchestrator): 556 server tests on the
        touched modules and 605 client tests green, lint clean; on dev,
        Hell's Paradise (imported, progress 7) shows episodes 1–6 as
        non-actionable "✓ Watched" pills with the tooltip, episode 7 as the
        actionable pill with "Unwatch" on hover, 8+ as "Mark watched", meta
        line "7 watched"; the Reviewer's retention-anchor clamp landed
  - [x] Marking episode N watched implies 1…N-1 watched, and Arc shows it
        that way (FR-W5): the manual mark goes down FR-S4's own path, raising
        list progress to N with one MAL progress write that never lowers, and
        writes **no** synthetic completion rows for 1…N-1 — retention instead
        anchors those episodes on the list entry's `updated_at`, clamped to the
        age of the bytes so a re-fetch is not swept within the hour, so their
        files go on the same G-day schedule. Its undo (owner, 2026-09-13,
        superseding the 2026-09-07 clarification): an explicit un-mark of the
        latest watched episode lowers progress to N−1 with one logged `manual`
        progress write — the only lowering write Arc sends, with the FR-M4
        guard still refusing every automatic one — while the auto-completed
        status is never rolled back. Verified 2026-09-13 (orchestrator): 556 server tests on the
        touched modules and 605 client tests green, lint clean; on dev,
        Hell's Paradise (imported, progress 7) shows episodes 1–6 as
        non-actionable "✓ Watched" pills with the tooltip, episode 7 as the
        actionable pill with "Unwatch" on hover, 8+ as "Mark watched", meta
        line "7 watched"; the Reviewer's retention-anchor clamp landed
  - [x] A show whose progress reaches its episode count (12/12) becomes
        `completed` automatically, in Arc and on MAL (FR-W5): one logged
        status write with cause `watch`, in the same transaction and the same
        PATCH as the progress. Only on an advance, only on a FINISHED show
        with a known count, and from **any** status — `on_hold` and `dropped`
        complete too (owner, 2026-09-13); airing shows, unknown counts,
        already-completed entries and rewatches change nothing. Verified 2026-09-13 (orchestrator): 556 server tests on the
        touched modules and 605 client tests green, lint clean; on dev,
        Hell's Paradise (imported, progress 7) shows episodes 1–6 as
        non-actionable "✓ Watched" pills with the tooltip, episode 7 as the
        actionable pill with "Unwatch" on hover, 8+ as "Mark watched", meta
        line "7 watched"; the Reviewer's retention-anchor clamp landed
  - [x] Clicking a show on the Catch up shelf did nothing (regression from
        the shelf drag: pointer capture on the press retargeted the click to
        the strip). Capture is now taken only once the 6 px drag threshold
        is crossed; two tests pin it. Verified 2026-09-13 (orchestrator) in
        Chrome on dev: a real click on a Catch up tile opened its series
        page; 599 client tests, lint clean. Shipped as hotfix 2
  - [x] Some airing shows are missing from the Schedule: Slime Season 4
        airs every Friday (next: episode 23, 2026-09-18 14:00 UTC) but is
        tagged `SPRING 2026` — a two-cour show that started in spring — and
        the schedule grid is built from the shows of the selected season
        only. The current week's grid now includes every `RELEASING`
        weekly-format show with an air time inside 7 days, whatever season it
        is tagged with (`airing_this_week`, merged with the season's own
        rows); the season tag is untouched and the card says "Since Spring
        2026". Prev/next views are unchanged — a catalogue browse, not a
        calendar. Home's "Catch up"/"New this week" needed no change (both
        are list-driven) and a test pins that; the daily and pre-air refresh
        sweeps were already season-blind, also now pinned. Verified 2026-09-13 (orchestrator): 205 schedule/catalogue/home
        tests and 608 client tests green, lint clean; on dev the Summer
        2026 grid now carries 27 airing shows tagged earlier seasons
        (Re:ZERO S4, Pokémon Horizons, LIAR GAME, …), each with a quiet
        "Since Spring 2026" line; prev/next season views unchanged
  - [x] The "New this week" shelf no longer labels tiles with an acquisition
        state (FR-W1, owner 2026-09-13): the card is the broadcast day, the
        time and the episode, plus a "✓ Watched" line when FR-W5 says the
        viewer has seen it — which on an imported list is most of them. The
        Show page keeps FR-A7's per-episode state in full. Verified 2026-09-13 (orchestrator): 556 server tests on the
        touched modules and 605 client tests green, lint clean; on dev,
        Hell's Paradise (imported, progress 7) shows episodes 1–6 as
        non-actionable "✓ Watched" pills with the tooltip, episode 7 as the
        actionable pill with "Unwatch" on hover, 8+ as "Mark watched", meta
        line "7 watched"; the Reviewer's retention-anchor clamp landed
  - [x] A deploy (worker restart) mid-transcode orphaned the job (owner hit
        it 2026-09-13 after hotfix 2; job 927 requeued by hand). Cause: the
        worker's own 30 s drain never ran because the compose service had no
        `stop_grace_period` and Docker killed it at 10 s. Fixed two ways: the
        worker requeues every `running` job locked by another identity at
        start-up (one worker per deployment, so any such job is orphaned),
        and the drain (`WORKER_DRAIN_TIMEOUT`, now 10 s) is paired with a
        15 s `stop_grace_period`, with a test that reads the compose file so
        they cannot drift. Verified 2026-09-13 (orchestrator): 206 job,
        worker, transcode and config tests green, lint clean
  - [x] The site should update itself when an episode becomes ready (and as
        acquisition states move) — no manual refresh to see a new tile on
        "Ready to watch" or a row flip to Ready on the Show page. First
        reading: today Watch Now and the Show page refetch on focus and on a
        fixed interval only. Built (architecture.md §5.9): Postgres
        `LISTEN`/`NOTIFY` on `arc_events`, published from inside the
        committing transaction by `transition()` and by the TMDB enrichment's
        apply step, fanned out by `GET /api/events` (server-sent events, one
        asyncpg `LISTEN` connection per api process, 100 streams each, 25 s
        heartbeat) and read by one `EventSource` per tab in `lib/events.ts`,
        mounted in `Layout.tsx`; events carry ids only and the client
        invalidates Watch Now, the show detail and (for admins) the
        acquisition status, coalesced over 300 ms, with a hidden tab dropping
        the stream after 60 s and catching up on return. Every existing
        polling interval is untouched as the fallback. Caddy proxies the
        stream with `flush_interval -1` and excludes it from `encode`. No push
        notifications, no sound: the page just stays true. Verified 2026-09-14 (orchestrator): 368 events/auth/acquisition/
        catalogue tests and 638 client tests green, lint clean; on dev the
        app opens one stream per tab, Postgres shows a single LISTEN backend
        and no idle transaction behind an open stream (the Reviewer's
        blocker), and a sample request/cancel arrived as `wanted` then
        `not_wanted` events within a second
  - [x] Matching robustness (owner: "failing on this matching is kinda
        embarrassing", 2026-09-13; dealer's choice on scope): movies, OVAs
        and specials are searched by bare title and accepted without an
        episode number; a symbol-stripped query variant (☆ ♪ ! ? : ~);
        the slash-title parser bug (`Fate/Zero` read as "Zero"); dub
        releases parsed and ranked below subs, never chosen over a sub;
        one query per stored synonym (capped); a **query corpus** fixture
        (real entries → real Nyaa names that must be found, run offline);
        and the episode row shows the last search ("searched 6 forms, 0
        results, next try 23:26") instead of a bare "Searching". Landed
        2026-09-14: all seven pieces — films/OVAs asked for by bare title and
        accepted only when the release says it is one (`movie`/`special` kind,
        a strict title comparison that forgives only the type word, year within
        one where both sides have one), a symbol-stripped variant of the two
        full titles at the *end* of the list (`MAX_QUERIES` 8 → 10, the slash
        added to the symbol set, and the whole list reordered so the cap cuts
        speculative forms rather than a marked entry's short forms), the
        slash-title parser fix (an explicit `parse(..., path=)` flag: ingest
        and the match job pass `path=True`, a Nyaa title is never split),
        `ParsedName.dubbed` ranking ahead of all four FR-A3 rules with a log
        line when a dub is taken for lack of anything else, up to two synonym
        queries counted last against the cap and floored at "must be a name",
        `tests/fixtures/query_corpus.txt` + `test_query_corpus.py` (17 real
        cases, offline: forms required, forms forbidden, releases accepted and
        rejected, ranking preferred), and `episodes.last_search_{at,forms,
        results}` (migration `4f2ab7c91d68`) behind `EpisodeOut.search` and the
        row's "Searching · 6 forms, 0 results · next try 23:26". Reviewer's two
        blockers (series packs accepted as films; the basename heuristic) and
        four should-fixes applied the same day. Verified 2026-09-14 (orchestrator): Reviewer's two blockers fixed
        (BD series packs no longer accepted as films — single mode requires
        a movie/special marker and scores strict subsets strictly; slash
        titles split only on real filesystem paths via an explicit flag);
        parser corpus 259/259, query corpus 17 cases; 828 matching tests,
        full client 644 and lint green; migration `4f2ab7c91d68` on dev
  - [x] Absolute episode numbering on sequels (SubsPlease `Jujutsu Kaisen -
        25` for S2 E1): offset from prequel episode counts via relations,
        accepted only when season agreement and the offset both hold — own
        item with a Reviewer, after this batch
       . Verified 2026-09-17 (orchestrator): Reviewer found no blocker; its
        should-fixes landed (only FINISHED prequels count, bare-base
        sequels spend no slots, a malformed relation never fails a search);
        562 matching/corpus/acquisition tests green, query corpus 18 cases,
        parser corpus 259/259, ruff/format/mypy clean

  - [x] Deployed 2026-09-14 as "M16 batch 2" (commit `621dd27`): migration
        `4f2ab7c91d68` ran on the host, `WORKER_DRAIN_TIMEOUT` set to 10 in
        the host env to match the 15 s stop grace, health 200 with 0
        warnings, no job left `running` after the restart, `/api/events`
        answers 401 without a session. Live proof of the matching fix: the
        owner's stuck One-Room TA episodes 1–2 were re-searched right after
        the deploy — 6 forms, ToonsHub `S01E01`/`S01E02` found and chosen,
        both downloading
  - **Batch 3 (owner, 2026-09-17, after the batch-2 deploy):**
  - [x] Player end-of-episode flow: at the 90 % completion mark show a small
        toast "Marked as watched" instead of the next-episode overlay; with
        1:30 or less remaining show the overlay offering "Next episode",
        "Keep watching" and "Back to the show" (owner's wording). Built
        client-only (spec FR-S5 rewritten, architecture §5.4a): the toast is
        raised by the server's `newly_completed` so a rewatch is silent, the
        card is derived from `ended || remaining <= 90 s` with "Keep watching"
        and Escape holding for the rest of the playback, "Next episode" is
        drawn only when the next one is ready, and both render inside the
        fullscreen element. The ⟲10 / ⟳10 glyphs were redrawn in the same
        pass (owner: the arc was on the wrong side) — one rewind, mirrored.
        61 Player tests green. Verified 2026-09-17 (orchestrator) in Chrome on dev: seeking to
        60 s before the end brought up the card ("Episode 2 isn't ready
        yet", Keep watching, Back to the show) with the video still
        playing; 61 Player tests
  - [x] Player: the ±10 s seek controls draw their semicircle on the wrong
        side; the glyphs should read as rewind (arc opening left) and
        forward (mirror) — owner, 2026-09-17.
        Verified 2026-09-17 (orchestrator): the redrawn glyphs read as
        ⟲10 and ⟳10 with the arc opening on the correct side; a test pins
        the forward glyph as the mirror of the back one.

  - [x] Shows the TMDB id map cannot reach (One-Room TA: AniList 205068 has
        no TMDB entry) get no stills or backdrop; their episode rows and
        cards should fall back to the show's poster (or backdrop when there
        is one) instead of the striped placeholder, and the "No episode
        pictures" line goes.
        Built 2026-09-17, client-only: `EpisodeArt` in `pages/Show.tsx` takes
        still → `backdrop_url` → key visual letterboxed in the 16:9 slot
        (`PosterWash` with `ground={null}`, the wash dropped because a show
        page is fifty rows where a shelf is eight); `backdropArt` added to
        `lib/anime.ts`; Home's tiles already had the chain and keep their
        wash; the `NO_STILLS` caption is gone and `tmdb_mapped` stays on the
        API for `awaitingStills`' polling rule. Verified 2026-09-17 (orchestrator) on dev: the unmapped
        Fate/stay night Heaven's Feel III row shows its poster letterboxed
        in the 16:9 slot instead of the stripes; the "no pictures" line is
        gone
  - [x] "Ready to watch" is derived from the New-this-week rows (aired in
        the last 7 days), so a ready episode of an older show (One-Room TA,
        aired 2026-08-27) never appears. Fix: a server-side "ready and not
        started by the viewer" query for the shelf, any air date, newest
        ready first.
        Built 2026-09-17: `progress.ready_to_watch` (ready state, list in
        watching/planned/on_hold, no `watch_progress` past 10 s, no
        completion, number above the list's progress; `renditions.ready_at`
        desc nulls last, cap 20) behind a new `ready_to_watch` array on
        `GET /api/home`; the client renders it and `readyToWatch`'s filter
        over `new_this_week` is gone. Verified 2026-09-17 (orchestrator): server-side `ready_to_watch`
        shelf with 13 new API tests (old ready episode listed, started or
        watched-by-progress or dropped ones not); live proof waits for the
        deploy (One-Room TA on production)
  - [x] The This-week panel shows "✓ Watched" on upcoming appointments
        (Slime episode 23, Mushoku episode 13): the flag is derived from the
        show's latest aired row and drawn beside the next episode's number.
        A future episode never carries a tick; the tick applies only to the
        aired episode the tile actually names.
        Built 2026-09-17: `ScheduleEntry.watched` (`bool | null`) on
        `GET /api/schedule`, answered by `api/schedule.watched_marks` — FR-W5
        for `next_episode`, and only where `next_at` is already past, so an
        upcoming slot sends null and two queries run only when a slot has
        aired; Home's `appointments()` reads it and `watchedThisWeek`'s
        lookup by show is gone. Verified 2026-09-17 (orchestrator) on dev: the eight upcoming
        appointments carry no tick; the API sends `watched` only for an
        aired named episode; 290 home/schedule/catalogue/playback tests
  - [x] Absolute episode numbering on sequels — approved by the owner; the
        item above moves into this batch with its own Reviewer.
        Built 2026-09-17 (spec FR-A4, architecture §5.1a/§6/§10):
        `nyaa.absolute_offset` sums the `PREQUEL` chain's episode counts
        through cached `anime` rows and **declines** the entry entirely on an
        uncached prequel, a null count, a prequel that has not finished airing
        (an announced total is the number likeliest to be wrong), two countable
        prequels at one hop, a loop, >10 hops or a format it cannot classify;
        films/OVAs in the chain are skipped (so *Jujutsu Kaisen 0* costs season
        two nothing). `queries()` then asks `Jujutsu Kaisen - 25` and `Jujutsu
        Kaisen 25` behind the romaji short forms — and only where the season
        marker left a shorter base behind, so an unmarked sequel spends no
        slots on a form nobody writes — `acceptable()` takes `N + offset` only
        from a release naming no season, and `filter_items()` drops every
        absolute candidate when a season-marked one for the same episode came
        back too. `jobs._prequel_offset` is the DB half and can never fail a
        search (a malformed relation blob declines and logs at WARNING);
        `search_release` logs at INFO which offset it used; `rank` explains the
        pick with "absolute numbering: release 25 = episode 1". Reviewer's
        three should-fixes and two nits applied the same day. 177 nyaa tests,
        query corpus 18 cases, 121 acquisition-job tests, ruff/mypy clean.
        Verified 2026-09-17 (orchestrator, shipped in 8cd03e4): full server
        suite and query corpus green, Reviewer fixes read; the marker below
        was left unticked by mistake and corrected 2026-09-18
  - [x] Schedule redesign (owner, 2026-09-17, replacing the dimming idea):
        show three days at a time instead of seven, starting with today;
        arrows on the day-and-date bar move through the week (the season's
        prev/next stays for browsing other seasons); rows are roomier with
        full show names and legible air times; today is marked; shows the
        viewer follows carry a small highlight. Long-runners and carried-in
        shows stay as they are — the room is what fixes the clutter.
        Built 2026-09-17, client-only (`pages/Schedule.tsx`, `weekDates` in
        `lib/schedule.ts`): today plus the next two days, a day-and-date bar
        ("Wed 17 Sep") with `GLASS_CIRCLE` chevrons and arrow-key support that
        stop at the week's ends, an accent underline and a "Today" chip on
        today, un-clamped titles with 15px times and 56px thumbs, and an ember
        left rule plus sr-only "On your list" on a followed row. A browsed
        prev/next season shows weekday names alone — no dates, no today, and
        the window opens on Monday — because only the live season's grid is a
        real week. Verified 2026-09-17 (orchestrator) on dev: three days from today,
        "Today" chip and ember rule, arrows at both ends, full titles and
        15 px times, five followed shows highlighted with sr-only "On your
        list"; a browsed season shows weekday names only; 61 Schedule tests
  - [x] Deployed 2026-09-17 as "M16 batch 3" (commit `8cd03e4`): no
        migration; health 200 with 0 warnings; the worker restarted cleanly
        and its first transcode is its own claim (no orphan). Live proof on
        production: "Ready to watch" now lists One-Room TA episodes 3 and 4
        (aired 2026-08-27, impossible under the old 7-day rule) beside the
        current-season episodes, and the This-week panel shows no tick on
        any upcoming appointment
  - **Batch 4 (owner, 2026-09-17, after the batch-3 deploy):**
  - [x] Hero art for long-runners (One Piece on production: AniList strip
        only, `backdrop_url` null, mapped to TMDB 37854, and NO enrichment
        job ever ran). Cause: the nightly art pass and Watch Now's on-demand
        hero enrichment are scoped to shows tagged this/next season, while
        the hero pool and the Schedule now carry in every airing show
        whatever season it started. Fix: the art passes target the same set
        the hero can pick — current/next season OR `RELEASING` with a
        recent air time — so a carried-in show is enriched the first time
        it is offered; backfill runs on the next sweep.
        Built 2026-09-17: one predicate, `tmdb/jobs.py::hero_pool_members`
        = `(current OR next season) OR on_air_this_week`, with the second
        clause extracted out of `catalog/schedule.py` and composed rather
        than restated (so the schedule's grid and the art passes cannot
        drift). Both art paths use it — the sweep's pass 2
        (`_needs_hero_pool_art`, art-only, popularity desc) and
        `enqueue_hero_art` (cap 12) — behind the unchanged `_mapped`,
        `_missing_key_art`/`_missing_hero_art` and `TMDB_API_KEY` gates;
        `sweep_candidates` now returns `SweepCandidate(anime_id, art_only,
        carried_in)` and the sweep logs `carried_in`. No migration, no
        backfill script: both queries are popularity-ordered, so One Piece
        is first on the next sweep and the next Watch Now load. 11 new
        tmdb-jobs tests and 2 new home tests; 219 pass across
        test_tmdb_jobs / test_home_api / test_schedule_api /
        test_catalog_jobs, ruff + mypy clean. Verified 2026-09-18 (orchestrator): 219 TMDB/home/schedule/catalogue
        tests green; on dev, one Watch Now load queued art-only jobs for the
        carried-in long-runners and Star Detective Precure, The Drops of God
        and BEYBLADE X had backdrops within seconds; One Piece on production
        gets its backdrop on the first Home load after the deploy
  - [x] Continue watching must not offer an episode that is effectively
        finished: past the completion mark or with less than 3 minutes
        left it leaves the shelf (and the next episode takes its place via
        Ready to watch).
        Built 2026-09-17: `continue_watching`'s end bound is now
        `position < duration × COMPLETION_FRACTION` **and**
        `position <= duration − CONTINUE_TAIL_S` (180 s, documented beside
        the resume ceiling), replacing `least(95 %, duration − 60 s)`;
        `CONTINUE_END_MARGIN_S` deleted. The hand-over needed no code — a
        completion row and the FR-S4 advance are Ready to watch's own two
        exclusions — and is asserted end to end: 89 % with 4:24 left listed,
        91 % not, 85 % with 2:30 left not, exactly 3:00 left listed, and a
        92 %-watched episode on neither shelf with its successor on Ready to
        watch. 161 playback + home API tests. Verified 2026-09-18 (orchestrator): 225 playback/home/TMDB tests green; on dev, a row seeded at 92 % left the shelf and one with exactly 3:00 left stayed, checked through GET /api/home
  - [x] The player starts playback when the page loads instead of waiting
        for a click (subject to the browser's autoplay policy: muted-start
        fallback or a one-click prompt only when the browser refuses).
        Built 2026-09-17, client-only (`Player.tsx` `beginPlayback`): the
        attempt is made after the resume seek, once per page behind a ref —
        audible, then one muted retry that raises a quiet "Tap to unmute"
        pill (retired by the pill or by `m`, through `onVolumeChange`), then
        nothing, leaving the existing play button and no error. `?paused=1`
        deliberately not added: no route opens the player without wanting it
        to play. Four autoplay tests (resolves / rejects-then-muted /
        rejects twice / unmuted from the keyboard). Verified 2026-09-18 (orchestrator): 679 client tests green; on dev, opening an episode from the Continue watching card resumed at 4:43 and played unmuted with no click, progress POSTs held back during the check
  - [x] The player's mark-watched control shows ✕ once the episode is
        watched, with hover/label "Mark unwatched"; ✓ with "Mark watched"
        before.
        Built 2026-09-17: one `WatchedGlyph` with a `cross` variant, so the
        glyph is the action and the fill/outline pair stays the Show page's
        pressed-pill treatment; the `watched_source == 'progress'` pill keeps
        the non-actionable filled ✓ and its tooltip. 65 Player tests. Verified 2026-09-18 (orchestrator): on dev an unwatched episode shows ✓ "Mark watched", an Arc-completed one ✕ "Mark unwatched" (label and hover), and one covered by list progress keeps the non-actionable ✓ with the FR-W5 tooltip
  - Batch 4 deployed 2026-09-18 as 3b1662b (no migration; host head
    4f2ab7c91d68). Post-deploy: `/api/health` ok with 0 config warnings,
    no orphaned running job, and the first Watch Now load queued the
    art-only TMDB jobs for the carried-in shows — One Piece had a
    backdrop within seconds.
  - [x] Audio track choice prefers the original over the first track
        (owner, 2026-09-18): *"series default language is jap, and sub is en.
        if there is no jap and the default is korean so be it, but jap is
        preferred."* `_pick_audio` was "the configured language, else the
        first audio stream", which burned the English dub into the rendition
        whenever a dual-audio release listed it first and the original track
        was untagged, Korean or Chinese. Built 2026-09-18, pure and
        server-only (`media/plan.py`): configured language (ja) → any
        non-English track, the container's default first, an untagged track
        counting as non-English → the container's default → the first track.
        `NOTE_NO_AUDIO_LANGUAGE` now names the rule that fired ("took the ko
        track (the container's default)", "took an untagged track", "took the
        first track, en") because that note is what the operator reads in the
        job row. No migration, no change to subtitles, acquisition, matching,
        MAL or the ffmpeg arguments. Eight audio tests, one per rule plus the
        configurable-language case; 65 plan tests and 89
        transcode/probe tests green. Verified 2026-09-18 (orchestrator): diff read, 96 transcode plan/job
        tests and make lint green; the ffmpeg argument list is unchanged apart
        from the mapped audio index
  - Demo account + audio fallback deployed 2026-09-18 as 69f6a90 (migration
    b63c05a9f1d2 applied on the host). Post-deploy: `/api/health` ok, head
    b63c05a9f1d2. The owner created demo@arc.atomworks.dev by invite; the
    orchestrator flagged and seeded it (One Piece, Attack on Titan, Demon
    Slayer, Jujutsu Kaisen, Frieren watching; Death Note and FMA:
    Brotherhood completed; Solo Leveling planned) and ran one
    recommendation pass (11 entries, gemini-3.5-flash). Ten wants appeared
    within a minute, four downloading; zero MAL writes, no MAL link. One
    Piece needed its progress reseeded at 1176 because the cached episodes
    past 1178 are 2027 air dates.
  - Failure banner + overrides editor deployed 2026-09-18 as ec52665 (no
    migration). Post-deploy: `/api/health` ok, no orphaned running job,
    and the demo account's Watch Now showed its first real row within
    minutes — Demon Slayer episode 11, "no metadata after 60 minutes — Arc
    retries daily", linking to the show page.
  - [x] Nyaa search narrows by release group for a **finished** show (FR-A4,
        owner 2026-09-18): *"the helper will compare sources to find the most
        optimal."* Arc only ever saw the newest 75 matches of each query form,
        and for an old show whose franchise kept going those 75 *are* the
        franchise. *Kimetsu no Yaiba* episode 10 came back on production as
        seven forms, 91 results and **zero** season-one singles: season 4,
        season 5, an Infinity Castle rip, remakes and batches, every one of
        them correctly rejected. The filter was right; the pool was three years
        too young. Paging was tried first and does not exist — **the RSS
        endpoint ignores `p=`** (and `s=`/`o=`); pages 1–3 of a query are
        byte-identical, so it cost 17 requests for the same 91 results.
        Nyaa ANDs every word of a query, so the reachable fix is a *narrower*
        question: `Kimetsu no Yaiba - 10 HorribleSubs` returns 30 items
        including the 2019 single at 5–8 seeders. Built 2026-09-18:
        `nyaa.group_queries` asks `<form> <group>` for the top three title
        forms only (romaji `- NN`, english `- NN`, romaji `SxxEyy`) × the
        groups — `rules.preferred_groups` first, per-show override included,
        then `DEEP_SEARCH_GROUPS = ("HorribleSubs", "SubsPlease",
        "Erai-raws")`, de-duplicated case-insensitively — form-major, run
        **after** the ordinary forms, **only** for a `FINISHED` entry
        (`deep_search`) and **only** while the merged pool holds fewer than
        `ENOUGH_CANDIDATES` = 3 acceptable releases, under a `MAX_REQUESTS` =
        20 ceiling counted across both kinds of form (≈38 s of 2 s pacing).
        An airing show asks none of them — its own week's release is inside the
        newest 75. Narrowed forms do not count against `MAX_QUERIES` (that cap
        is about spellings of the title) and are reported in `Search.requests`
        rather than `Search.forms`, so the episode row's "N forms" is unchanged
        and `search_release` logs both (no new column, no migration). Nothing
        changed about which releases are acceptable, the ranking, batch
        rejection or the retry schedule: a narrowed form's results merge by
        info hash and go through the same filter and ranker. **Small call for
        review:** the three built-in group names are hard-coded — a claim about
        who uploads anime, which will age — and sit behind whatever an admin
        has preferred. 14 new nyaa tests and 2 new job tests (the production
        case end to end, and the airing show that must not narrow); 171 nyaa,
        144 acquisition-job/corpus cases green, `make lint` clean. Verified 2026-09-18 (orchestrator): 315 nyaa/acquisition/corpus tests and
        make lint green; live against Nyaa, Kimetsu no Yaiba episode 10 went
        from 0 acceptable candidates (91 results) to 3 with the HorribleSubs
        1080p single ranked first in 8 requests, and episode 11 now prefers the
        8-seeder HorribleSubs release over the 1-seeder one that died on
        production; RSS paging was confirmed a no-op (identical pages), which is
        why the first draft was redirected to narrowing
  - [x] A transcode is not claimed into a worker slot the encoder cannot serve
        (owner, 2026-09-18, production). `WORKER_CONCURRENCY=2` against an
        effective `MAX_TRANSCODES=1`: after a deploy the two lowest priorities
        in the queue were both transcodes, both were claimed, one encoded and
        the other sat in the second slot for **25 minutes at 0 %**, parked on
        `transcode_semaphore` and heartbeating exactly as the media docstring
        promises it would. Both slots were then holding transcodes, so every
        short job starved for the length of an encode — the `compute_wants` for
        the episode the owner had just finished did not run for half an hour,
        and neither did its `mal_push`. Nothing was misbehaving; the mistake was
        claiming work the encoder could not start. Built 2026-09-18:
        `jobs/loop.process_caps(settings)` is a `{job type: cap}` mapping —
        `transcode` → `max_transcodes`, the type named from
        `media/names.TRANSCODE`, and the only entry — and `run_worker_loop`
        counts what it is running by type and passes the types at their cap to
        the claim as `exclude_types`, which is one `Job.type NOT IN (…)` in
        `claim_statement` / `claim_one` and changes nothing else about the
        ordering, the `LIMIT 1` or the `SKIP LOCKED`. The free slot therefore
        goes to the highest-priority *other* job and the queued transcode stays
        `pending`, claimed in its usual order the moment an encode ends. One
        INFO line when the gate closes ("at the per-process cap; claiming other
        work until a slot frees") and one when it opens ("below the per-process
        cap; every job type is claimable again"), not one per poll. The media
        semaphore is untouched and deliberately so: it is still the guard for
        the two cases the loop cannot see — a second worker process on one host,
        and `MAX_TRANSCODES` lowered under a claim already made — and
        `media/jobs.py`'s docstring now says which half does what. No schema
        change, no new setting, no change to any job priority. Five new queue
        tests (the production queue end to end, the raised cap, the `claim_one`
        exclusion, the compiled statement with no `NOT IN` when nothing is
        excluded, and the caps mapping); 43 queue cases and the 103
        transcode/admin/worker cases around them green, then the whole server
        suite (3503) and `make lint` clean. Verified 2026-09-18 (orchestrator): 245 job/transcode/nyaa tests and make
        lint green; the new loop test reproduces the production queue
        ([transcode p10, transcode p20, compute_wants p120] at concurrency 2,
        one encoder) and fails without the gate; deployed to the same host the
        incident happened on
  - Group narrowing + worker cap gate deployed 2026-09-18 as 93b88cb (no
    migration). Post-deploy: `/api/health` ok, the queue fully drained
    within seconds of the worker start (the previous deploy left 39 jobs
    behind a parked encode); Demon Slayer 2019 episode 10 re-searches on
    its FR-A6 retry at 04:47 UTC, episode 11 on its daily retry.
- [x] **Batch support with selective download for finished shows** (FR-A4
      amendment + FR-A11, owner 2026-09-18): *"build batch support with
      selective download."* Group narrowing (93b88cb) reaches the 2019 singles
      for many old shows and for some there are none — *Kimetsu no Yaiba* has
      seeded batches and nothing else. FR-A4's "never fetch whole seasons" is
      about bytes, so a **finished** show with **no acceptable single** may
      take a batch covering the wanted episode and download **only that
      episode's file**: the `.torrent` is fetched from Nyaa and added **as a
      file, stopped** (the magnet route cannot work — `filePrio` is refused
      without metadata), every file set to priority 0, the identified ones to
      1, the selection **read back and verified**, then started, so no
      unwanted byte is ever fetched. Data model: `torrents.episode_id`
      nullable with `kind` (`single`|`batch`) and a `CHECK` tying them,
      `save_path`/`total_size`/`wanted_bytes`, and a `torrent_files` table
      (index, path, size, episode, wanted, priority, progress) with a partial
      unique index making "one live claim per episode" a database fact. One
      batch serves several wants — episode 11 attaches to episode 10's torrent
      for **zero** Nyaa requests — and a `qbit_reselect` job owns every later
      change of selection plus the keep/stop/delete disposition. Retention
      deletes the **file** and keeps the torrent, which falls out of the
      nullable `episode_id` rather than being coded for. A file Arc cannot
      identify is **not downloaded**: the episode keeps FR-A6's retry and says
      so (FR-A7). Airing shows, films and one-episode entries are untouched,
      the parser and query corpora must pass unchanged, and no batch candidate
      is ever accepted by `acceptable()`'s default.
      Plan: `notes/design/batch-selective-download-plan.md` (Plan agent,
      2026-09-18), eight tasks T1–T8 grouped into six Writers W1–W6.
  - [x] W1 (T1+T2) — data model, migration and the qBittorrent calls.
        Built 2026-09-18. `TorrentKind` (`single`|`batch`) in
        `models/enums.py`; on `torrents`, `episode_id` nullable, `kind` NOT
        NULL DEFAULT `single`, `save_path`, `total_size`, `wanted_bytes` and
        the table-level `ck_torrents_kind_episode`; the new `torrent_files`
        table with `UNIQUE (torrent_id, file_index)`, the partial index on
        `episode_id` and the partial **unique** index
        `ux_torrent_files_one_wanted_per_episode` on `episode_id WHERE wanted
        AND episode_id IS NOT NULL`. One hand-written revision,
        `c3f81a5d27be` (revises `b63c05a9f1d2`), **no backfill** — every
        existing row is a single by default — whose `downgrade()` restores the
        `NOT NULL` and whose docstring says a batch row must be deleted first.
        On the client (`acquisition/qbit.py`): `FILE_OFF`/`FILE_ON`,
        `MAX_TORRENT_FILES` (500), `BATCH_DIR`, `batch_save_path_for`, the
        `FileInfo` dataclass with a tolerant `from_json` (the position is the
        index on a pre-4.4 client), and `files()`, `file_priority()`,
        `start()` (404 → `torrents/resume`) and `add_file()` — multipart, both
        `stopped` and `paused`, reusing `_added()`/`has()` so a duplicate add
        is idempotent like `add()`. `add()`, `stop()`, `delete()`,
        `apply_policy()` and `torrents()` are untouched, and nothing yet
        writes a batch row, so singles take byte-identical paths. `QbitStub`
        grew `torrents/files` (seeded per hash), `torrents/filePrio`
        (recorded **in order** and applied, so the read-back the byte
        guarantee needs is real), `torrents/start`/`resume` with the 4.x 404,
        and a multipart `torrents/add` branch that keeps the blob and honours
        `stopped`. 37 new tests (24 qbit-client, 9 model, 4 migration); the
        whole server suite 3540 green and `make lint` clean. Verified 2026-09-18 (orchestrator): full server suite 3719, client 724,
        lint clean; two Reviewer rounds (4 blockers, 14 should-fixes, all
        fixed and re-verified); on dev's real stack Chivalry of a Failed
        Knight (FINISHED, no seeded single) chose the HorribleSubs 01-12 pack,
        mapped 12 files to episodes 1–12, enabled exactly two (3 and 4, 0.6 GB
        of 3.4 GB), read back the selection, started it, attached episode 4 in
        the same pick, and only those two files exist on disk; the show page
        says "from a batch" and the Admin tab "batch · selected files only";
        the qBittorrent 5.2.3 file-priority contract was also proven directly
        with a 26-file Kimetsu pack (one file downloaded, the rest at zero)
  - [x] W2 (T3) — Nyaa: batch candidates, ranking and the `.torrent` fetch.
        Built 2026-09-18. `Candidate` gained `covers` (the episodes a name
        claims, `()` for a pack that claims none), `is_batch` and
        `torrent_url`; `acceptable(…, batches=False)` — **the default is the
        guarantee**, so every existing caller, all 20 corpus cases and every
        current rejection are unchanged — turns the early batch rejection into
        a classification when asked: remake and seeders first as always, then
        a range that must cover the episode (or `number + offset` under the
        absolute rule, same four conditions as a single), a pack naming no
        range allowed through with `covers=()`, season agreement, the title
        threshold, a dub ranked rather than filtered, and a film refused
        outright. `filter_items(…, batches=, only_batches=)`;
        `rank(…, wanted_numbers=)` with one new term, `-covered_wanted`,
        directly behind the dub and **for batches only** (a single's
        five-tuple is asserted unchanged; the count floors at one so an empty
        `wanted_numbers` is neutral); `Search.batches`, filled only where
        `not ranked and deep_search(anime) and not single`, out of the
        **already-merged pool** for **zero** extra requests. `NyaaClient._fetch`
        returns the `httpx.Response` (`search` reads `.text`) and
        `torrent_file()` reads `.content`: one paced, never-cached request,
        refused off nyaa's own host, over `MAX_TORRENT_BYTES` (1 MiB) or not
        starting `d`. 33 new tests in `test_nyaa.py`, 2 new corpus blocks
        (*Kimetsu no Yaiba* episode 10 and episode 20) with `batch_accept` /
        `batch_reject` fields and a guard test asserting every batch the
        corpus rejects still rejects with the argument defaulted off; nothing
        fetches a batch yet, so `Search.forms` and the airing-show path are
        untouched.
        **Corrected the same day, after the orchestrator's live check:** the
        "zero extra requests, the packs were in the pool all along" claim was
        true of *Kimetsu no Yaiba* episode 10 by accident — `10` is a token of
        `1080p` — and false in general. Every query form carries the episode
        number, no batch release name carries one, and Nyaa ANDs the words of
        a query, so a numbered search's pool holds **no batch items at all**:
        *One Week Friends* ep 3, 16 results and 0 batches; *Chivalry of a
        Failed Knight*, 13 and 0; *Dagashi Kashi 2*, 10 and 0 — and
        `Search.batches` could never be non-empty for any of them. So a new
        pure `nyaa.batch_queries(anime)` builds up to three **numberless**
        forms — `<romaji base>`, `<romaji base> BATCH`, `<english base> BATCH`
        where the english base differs (`BATCH_WORD`, `MAX_BATCH_QUERIES`) —
        asked inside the existing `not ranked and deep_search and not single`
        branch, **before** the batch filter, deduplicated against the forms
        already asked, each paced and cached, counted in `Search.requests` and
        never in `Search.forms`, and under the same `MAX_REQUESTS` (20)
        ceiling: worst case per episode is unchanged at 20 requests. The
        three slots are **reserved** (orchestrator, 2026-09-18): the group
        narrowing now stops at `MAX_REQUESTS - MAX_BATCH_QUERIES` (17) for a
        `deep_search` entry that is not a single, so the ten-title-forms +
        eighteen-narrowed case asks seven narrowed forms and then the three
        packs — 20 in total — instead of never reaching them, which was the
        shape most likely to have nothing but packs. A film keeps the plain
        ceiling and an airing show never narrows. Nine more tests (the *One
        Week Friends* pool with 0 batches end to end, the form list carrying
        no digit, the season-stripped base, the two-form single-title case,
        not asked when a single was found, not asked for an airing show, the
        reservation, a film's plain ceiling, and the dedupe), and two existing
        narrowing tests updated for the three new requests (16 → 19) since
        that is a real behaviour change rather than a regression; `forms`
        unchanged everywhere. Verified 2026-09-18 (orchestrator): full server suite 3719, client 724,
        lint clean; two Reviewer rounds (4 blockers, 14 should-fixes, all
        fixed and re-verified); on dev's real stack Chivalry of a Failed
        Knight (FINISHED, no seeded single) chose the HorribleSubs 01-12 pack,
        mapped 12 files to episodes 1–12, enabled exactly two (3 and 4, 0.6 GB
        of 3.4 GB), read back the selection, started it, attached episode 4 in
        the same pick, and only those two files exist on disk; the show page
        says "from a batch" and the Admin tab "batch · selected files only";
        the qBittorrent 5.2.3 file-priority contract was also proven directly
        with a 26-file Kimetsu pack (one file downloaded, the rest at zero)
  - [x] W3 (T4) — `batch.py`, the file plan, `search_release`'s batch branch
        and the `batch_fallback` kill switch. Built 2026-09-18. New
        `arc/services/acquisition/batch.py`: `plan_files` (**pure** — the
        file→episode map through `library/parser.parse` on each basename, with
        `nc`/`batch`/`movie`/`special`/`unknown` and non-video files mapping to
        nothing, season agreement, the **candidate's own** absolute offset so a
        per-season pack is read per-season, the title floor for a file that
        names a title, and **exactly one** file per wanted episode or
        `refused_reason`), `verify_selection` (pure: nothing selected that was
        not asked for, nothing asked for left off, names/sizes/count
        unchanged), `targets` (the searched episode plus the live wants the
        release's own name claims, so a half-season pack is not refused for an
        episode it never claimed), `claim_existing` (checked **before Nyaa is
        asked at all** — the second episode of a pack costs zero requests),
        `record_batch` (the `kind=batch`/`episode_id NULL` row and one
        `torrent_files` row per file; raises by name on a hash another search
        took first, so the retry attaches), `start_downloading` and the
        `UNREADABLE_BATCH` sentence. `jobs._take_batch` runs the eight calls in
        order — `.torrent` → multipart `add` stopped → `files` → `plan_files`
        → `filePrio 0` for **every** index → `filePrio 1` for the wanted ones
        → `files` read back and verified → `start` — deleting the pack on any
        refusal and trying the next candidate, and taking FR-A6's retry with
        FR-A7's own sentence when none is left. `names.py` gained
        `QBIT_RESELECT`, priority 60 and `reselect_dedupe_key` (the handler is
        W4's). New settings key `batch_fallback` (bool, default true, FR-D2):
        `DEFAULT_SETTINGS`, `settings._VALIDATORS`, a lenient
        `rules.batch_fallback` reader, revision `d81f4b6ca3e7` seeding it, and
        a toggle row in Admin → Rules with one sentence of help.
        **Reviewer round applied the same day**, and two of the nine were
        blockers. The `torrents` row is now reserved (`reserve_batch`, flushed)
        **between** the add and the first `filePrio`, with `record_files`
        writing the sizes and per-file rows after the start: of two searches
        racing on one pack the loser used to run `filePrio 0` over every index
        of a torrent the winner had already selected and *started*. And
        `QbitClient.files` now **raises** on a row it cannot parse instead of
        dropping it — a dropped index is one that never gets turned off and
        never appears in the read-back, so it would have downloaded unseen.
        Then: `torrents/stop` after the add (a torrent the client already holds
        is reported as added whatever state it is running in); the **hash** must
        be confirmed, not just the success; an empty listing is a refused
        candidate; `torrent_file` re-checks the answering URL and the
        `Content-Length`; a free rider the pack does not hold is dropped rather
        than refusing it; `claim_existing` skips `missing` too and is gated by
        `batch_fallback` (turning the switch off stops new files being enabled,
        not just new packs); only `wanted` episodes ride along, and
        `covered_wanted` counts that same set; an unnamed-range pack is read
        with the entry's absolute offset; a pack Arc could not read leaves a
        `qbit_state = 'unreadable'` tombstone so it is not re-fetched every six
        hours, while an episode whose candidates were only *skipped* keeps
        FR-A6's ordinary reason. 78 new tests (38 pure in
        `tests/test_batch_plan.py`, 32 in `tests/test_acquisition_jobs.py`, 4 in
        `test_nyaa.py`, 3 in `test_qbit_client.py`, 1 client); singles, airing
        shows, films, paused and storage-held runs asserted to make no
        multipart add at all. Verified 2026-09-18 (orchestrator): full server suite 3719, client 724,
        lint clean; two Reviewer rounds (4 blockers, 14 should-fixes, all
        fixed and re-verified); on dev's real stack Chivalry of a Failed
        Knight (FINISHED, no seeded single) chose the HorribleSubs 01-12 pack,
        mapped 12 files to episodes 1–12, enabled exactly two (3 and 4, 0.6 GB
        of 3.4 GB), read back the selection, started it, attached episode 4 in
        the same pick, and only those two files exist on disk; the show page
        says "from a batch" and the Admin tab "batch · selected files only";
        the qBittorrent 5.2.3 file-priority contract was also proven directly
        with a 26-file Kimetsu pack (one file downloaded, the rest at zero)
  - [x] W4 (T5) — the batch poll's per-file completion and the `qbit_reselect`
        job. Built 2026-09-18. `poll_qbit` keeps its original query for singles
        (`WHERE episode_id IS NOT NULL`, which the inner join already said, so
        that loop is byte for byte what it was) and adds a **second loop** over
        the batch rows off the same one `torrents/info` answer: `torrents/files`
        once per *in-flight* pack and **not at all** for a settled one (every
        wanted row complete and the client reporting it stopped,
        `jobs.SETTLED_STATES`), per-file progress onto `torrent_files` matched by
        `file_index`, and a wanted file crossing `COMPLETE_PROGRESS` getting
        `completed_at` and the **ordinary** hand-off for its own episode — the
        row's own path, never `largest_video`, which inside a pack is another
        episode — then `downloading → downloaded → matching` with no new state
        edge. The hand-off is retried off the row rather than the listing, so a
        file that lands a moment late is not stranded at `downloaded`. A pack
        whose every wanted file is in gets `torrents.completed_at` and is
        **stopped and kept** (whatever `QBIT_SEEDING` says; never deleted here).
        A stall (`stall_reason` unchanged) and a pack gone from the client both
        un-want the **wanted and not yet complete** rows and take those episodes
        to `unavailable`, leaving a file already handed off alone — the un-want
        matters because `ux_torrent_files_one_wanted_per_episode` would
        otherwise refuse the episode its next pack. A stall deletes with files
        through the same `DELETE_ON_SIGHT` list **only when the pack has handed
        the library nothing** (orchestrator, 2026-09-18); one holding any
        completed row is *stopped* and kept, since `deleteFiles=true` would take
        a playable episode's file out from under the library, and those bytes
        are retention's per episode (FR-T1). `stalled` batch rows stay in the
        query so an undelivered request is retried and re-decided the same way.
        A wanted file the client reports at
        priority 0 is logged at WARNING and never re-enabled. New handler
        `qbit_reselect` (payload `{torrent_id}`, idempotent because **the rows
        are the instruction**): `batch.listing_mismatch` first (same count, same
        name per index, else ERROR and nothing written), `filePrio` 0 for the
        rows now off before 1 for the ones now on, then `batch.disposition()` —
        KEEP → start, or stop where everything wanted is already in; STOP → stop
        and keep the row, so the next episode attaches for nothing; DELETE →
        `deleteFiles=true` and the row goes, `torrent_files` cascading.
        `batch.LIVE_STATUSES` — what STOP is decided by — is `watching`,
        `planned` **and `on_hold`** (orchestrator, 2026-09-18), wider than the
        reconciler's two by design: a paused viewer comes back, and FR-A11's
        parenthetical was extended to say so. 25 new
        tests (16 in `tests/test_acquisition_jobs.py`, 9 pure-ish in the new
        `tests/test_batch_disposition.py`); the 154 existing acquisition-job
        tests, the single-episode poll among them, are untouched and green, and
        the whole server suite is 3678 green with `make lint` clean. Verified 2026-09-18 (orchestrator): full server suite 3719, client 724,
        lint clean; two Reviewer rounds (4 blockers, 14 should-fixes, all
        fixed and re-verified); on dev's real stack Chivalry of a Failed
        Knight (FINISHED, no seeded single) chose the HorribleSubs 01-12 pack,
        mapped 12 files to episodes 1–12, enabled exactly two (3 and 4, 0.6 GB
        of 3.4 GB), read back the selection, started it, attached episode 4 in
        the same pick, and only those two files exist on disk; the show page
        says "from a batch" and the Admin tab "batch · selected files only";
        the qBittorrent 5.2.3 file-priority contract was also proven directly
        with a 26-file Kimetsu pack (one file downloaded, the rest at zero)
  - [x] W5 (T6) — cancel, reject and retention for a batch-backed episode.
        Built 2026-09-18. One sentence behind all of it: **no path may do what
        the single path does**, because `qbit_cancel` and the retention sweep
        both delete a hash *with its files* and a pack's files belong to several
        episodes. So each caller gives back one `torrent_files` row and queues
        `qbit_reselect`, which is where the pack's fate is already decided (W4).
        `wants.cancel_if_unwanted` takes a **new branch before** its existing
        two writes — the episode's live claim is un-wanted, the same
        `downloading → not_wanted` edge is taken, `qbit_reselect` is enqueued,
        and `torrents.qbit_state` is **not** touched; the single path is byte for
        byte unchanged and `release_if_unwanted` needed nothing (it only acts on
        states with no bytes). `qbit_cancel` needed no change at all and is
        asserted to be unreachable for a batch (it selects on `episode_id`
        *and* `cancelled`; a batch row matches neither), so the cancel job queued
        beside it finds nothing. `samples.cancel_sample` inherited the whole
        branch through the two helpers it already called. `reject.reject_download`
        gains the mirror branch: `episode_id_of` answers `None` for
        `downloads/batch/<hash>/…` by design, so a new pure `batch_member_of`
        reads `(info hash, path inside the torrent)` out of that layout and finds
        the row it names — the episode goes `unavailable` with `WRONG_FILE`
        exactly as today, the shared torrent is **never** marked `rejected`, and
        this is the **one** caller that also clears `episode_id` on the row,
        because otherwise FR-A6's fortnight of retries is handed the identical
        wrong file back by `claim_existing` every day. Retention needed
        `Targets.torrent_file_ids` (loaded set-based in `_facts`, named by the
        preview and the dry run) and one step in `delete_episode_files`
        **before anything is unlinked**: un-want the rows and queue the
        re-selection, so a pack started again for another episode cannot
        re-fetch what was just removed; `episode_id` is kept, so FR-T3's
        "re-acquired" is `claim_existing` with no Nyaa request. The rest of
        retention needed nothing — the file was already a loose file charged at
        its own `media_files.size` and the pack was already unreachable by hash,
        both falling out of the nullable `episode_id` — and `retained_usage` is
        untouched. The three shared helpers live in a new
        `arc/services/acquisition/claims.py` rather than in `batch`, because
        `batch` reaches `nyaa` → `library.parser` → the library package's
        `__init__` → the catalogue, and the catalogue imports `wants`: a
        module-level `import batch` from the reconciler closes that circle.
        **Second review round, all applied 2026-09-18.** Two blockers: a row
        turned back on by `claim_existing` now forgets `completed_at` and
        `progress` — kept, they told the job there was nothing to fetch, told
        the poll the pack was settled and told the hand-off to look for a file
        retention had deleted, once a minute, with the episode stranded in
        `downloaded` holding the claim that stops it being fetched any other
        way — and **the poll is now the reconciler for a pack's selection**,
        since `enqueue` deduplicates against *running* jobs, so a want changing
        mid-flight was dropped and the running job wrote the stale answer with
        nothing left to correct it; a file whose selection disagrees with its
        row, either way round, is logged and re-queued. That supersedes the
        owner's "a file switched off in the Web UI is left off" (new dated line
        in spec.md for the owner to object to). Four should-fixes: a listing
        mismatch also marks the pack `missing`, so its episodes end with the
        ordinary sentence instead of stranding; `disposition` never DELETEs a
        pack with a `completed_at` row, because the library may hold those bytes
        (and retention therefore clears the stamp with the file it deletes);
        `qbit_reselect` and `claim_existing` both take `FOR UPDATE` on the pack
        and the verdict is read after the listing check, so a DELETE cannot race
        an attach; and `stall_reason` treats the client's `error` and
        `missingFiles` as a failed attempt with no threshold — a pre-existing
        gap for singles that retention unlinking a running pack's file makes
        likely. Plus three docstring corrections and an M17 bullet for the one
        thing left uncovered: a cancelled member's partial bytes sit in
        `downloads/batch/<hash>/` with nothing naming them until the pack
        reaches DELETE (documented in architecture §5.7). 27 new tests in all
        (18 in the first round, 9 in the fix round), every existing
        single-episode cancel, reject and retention test unchanged and green,
        the whole server suite 3703 green (1 deselected, the slow marker) with
        `make lint` clean. Verified 2026-09-18 (orchestrator): full server suite 3719, client 724,
        lint clean; two Reviewer rounds (4 blockers, 14 should-fixes, all
        fixed and re-verified); on dev's real stack Chivalry of a Failed
        Knight (FINISHED, no seeded single) chose the HorribleSubs 01-12 pack,
        mapped 12 files to episodes 1–12, enabled exactly two (3 and 4, 0.6 GB
        of 3.4 GB), read back the selection, started it, attached episode 4 in
        the same pick, and only those two files exist on disk; the show page
        says "from a batch" and the Admin tab "batch · selected files only";
        the qBittorrent 5.2.3 file-priority contract was also proven directly
        with a 26-file Kimetsu pack (one file downloaded, the rest at zero)
  - [x] W6 (T7+T8) — the library prior, the API and the UI, and the doc pass.
        Built 2026-09-18, and it is the half of the feature a person can see.
        **Library (T7):** `library/jobs._expected_episode` — the source of the
        prior the *suggestion* model is given, since a suggestion asked from the
        review page days later has no payload to carry one — gains a second
        source. A single's episode is read from its save path; a pack's cannot
        be, because `downloads/batch/<hash>/` is named for the torrent precisely
        so no id can be read out of it, so the claim is read from the
        `torrent_files` row instead. The lookup is **shared, not duplicated**:
        `reject.batch_member_of` (W5's pure layout reader) and a new
        `reject.batch_file_of` (the row it names) are the one implementation,
        and `reject._reject_batch_member` now calls it too. It stays the
        **existing** prior at its existing weight (plan D4): `matcher.py` is not
        touched, FR-L4's confidence and title floors still decide, and a member
        whose own filename says another show still goes to review — which is
        the test that would fail if anybody ever turned a `torrent_files` row
        into a link. **API and UI (T8):** `episode_extras.torrents_for` resolves
        a batch-backed episode through the `torrent_files` row that still claims
        it and returns an `EpisodeRelease` (the torrent, the **file's**
        progress, and `batch`), so an episode row shows its own percentage and
        not the pack's 93 %; `ReleaseOut` gains `batch`, the Show page's meta
        line says `from a batch` after the group, and `releaseLine` does the
        same. A claim given back stops answering for the episode at once. The
        admin panel: `GET /api/acquisition/qbit` sends `kind` and
        `wanted_bytes` (and `total_size` is on no API at all — a pack's payload
        is not a figure anything may read), the Acquisition tab marks a pack
        "batch · selected files only", sizes it by the files Arc asked for and
        reads its null episode as "several" rather than "not linked", and the
        retention preview sends `torrent_files` per row for the Storage tab's
        one line, "N batch file claims released". **Doc pass:** spec FR-A7 and
        the §5 page table now say what a batch-backed row shows; architecture
        §5.2a's "a batch never reaches disk by acquisition" was stale and is
        corrected, with the prior's two sources written out; §5b carries the
        three API shapes; §5.7 names the preview field; §6's "a batch is never
        picked" now says "by the ordinary path". 8 new server tests and 7 new
        client ones, the whole server suite 3711 green (1 deselected) and 724
        client, `make lint` clean, `matcher.py` unmodified. Verified 2026-09-18 (orchestrator): full server suite 3719, client 724,
        lint clean; two Reviewer rounds (4 blockers, 14 should-fixes, all
        fixed and re-verified); on dev's real stack Chivalry of a Failed
        Knight (FINISHED, no seeded single) chose the HorribleSubs 01-12 pack,
        mapped 12 files to episodes 1–12, enabled exactly two (3 and 4, 0.6 GB
        of 3.4 GB), read back the selection, started it, attached episode 4 in
        the same pick, and only those two files exist on disk; the show page
        says "from a batch" and the Admin tab "batch · selected files only";
        the qBittorrent 5.2.3 file-priority contract was also proven directly
        with a 26-file Kimetsu pack (one file downloaded, the rest at zero)
  - Batch support deployed 2026-09-18 as f1e75cb (migrations c3f81a5d27be and
    d81f4b6ca3e7 applied on the host; `batch_fallback` seeded true). Post-
    deploy: `/api/health` ok, every existing torrent row a `single`, no
    orphaned running job. Also observed the same morning: Demon Slayer
    episode 10 on the demo account went searching → ready on its own via
    the group narrowing (93b88cb), which is what the narrowing was for.
- [x] Per-show overrides UI for group/resolution
      Built 2026-09-18 (FR-A3, FR-D2; spec §4.7, §5 page table; architecture
      §4 `settings`, §5b). The `override:anime:<id>` row the ranker has
      honoured since M6 is now editable from the product. Server:
      `settings.validate_override` (pure, the *same* two validators the global
      keys use), `write_override` / `delete_override` (flushed, one INFO line
      per change with the previous value, an override naming neither field is
      a deletion rather than a stored `{}`, `NoSuchAnime` → 404) and
      `read_override`; routes `PUT /api/settings/overrides/{anime_id}` (body
      `{preferred_groups: string[] | null, resolution: string | null}`,
      answering the `OverrideOut` written or `null` when it removed the row)
      and `DELETE` the same path (204, idempotent, and it does not require the
      show to exist). The show page reads its own override from an **admin-only
      `override` field on `GET /api/anime/{id}`** rather than a third route, so
      the page's query count is unchanged. No schema change, no migration, and
      nothing enqueued — like every rule change it applies to the next search.
      Client: a "Release rules" chip beside the Episodes heading on the show
      page (admins only) with a one-line summary — "Overrides: SubsPlease ·
      720p" — opening an inline form (comma-separated groups, a resolution
      select with "Use global", Save, Clear, 422s shown under the field they
      named); Edit and Remove per row in Admin → Rules, with the settings and
      show queries invalidated so the table and the show page agree; hooks and
      the shared `parseGroups`/`overrideSummary` helpers in `lib/admin.ts`.
      Small calls: the groups field is comma-separated text on both screens
      (an override is typically one group) and de-duplicated
      case-insensitively on save, mirroring the server; an empty groups box
      plus "Use global" is a removal; Remove asks first, through the admin
      page's existing `ConfirmButton`. Tests: server 3482 (25 new in
      `tests/test_settings_overrides.py` — service, routes and one that proves
      `load_rules` reads what was written — and 17 more in
      `tests/test_settings_rules.py` for the pure validator), client 716 (12
      new across `Show.test.tsx` and `Admin.test.tsx`); `make lint` clean.. Verified 2026-09-18 (orchestrator): 278 settings/override/acquisition
      tests, 716 client tests, lint clean; on dev the show-page control wrote
      `override:anime:76` with de-duplicated groups, the Admin Rules row edit
      added 720p, Remove asked first and deleted the row; the summary line and
      the table agreed at every step
- [x] Accessibility pass (keyboard nav, contrast) — **not doing** (owner, 2026-09-18: dropped from M16)
- [x] Performance: playlist/segment caching headers, DB indexes reviewed.
      Reviewed 2026-09-18 (orchestrator, no code change): segments already
      ship `private, max-age=31536000, immutable` with an ETag and 304
      handling and playlists revalidate (media_stream.py, since M8). On
      production (30,661 episodes, 16,412 jobs) `EXPLAIN ANALYZE` shows the
      queue claim on `ix_jobs_status_run_after_priority` (4 buffers), per-show
      episode lookups on `uq_episodes_anime_id_number` (10 buffers), and the
      one sequential scan — episodes by state — at 578 buffers, about a
      millisecond, reached in practice through the user's wants index. No
      index is justified at this scale; revisit when episodes pass ~500k
- [x] Bump TypeScript to 7.x once typescript-eslint supports it (blocked as
      of 2026-09-05; see architecture.md decision log) — **not doing in M16** (owner, 2026-09-18: TS 7 is not ready; revisit when typescript-eslint supports it)
- [x] Responsive/accessibility items not already closed by M15 — **not doing** (owner, 2026-09-18: dropped from M16)
- [x] Full test suite green in CI; coverage report — built 2026-09-18:
      `.github/workflows/ci.yml`, on push to `main` and on every pull request,
      three parallel jobs with per-toolchain caches. **server**: a `postgres:18`
      service container, uv + Python 3.14, `uv sync --all-groups`, then
      `pytest -q -m "not slow and not live" --cov=arc` (Cobertura + terminal);
      no ffmpeg is installed because every non-`slow` test fakes the binary on
      PATH. **client**: pnpm 10.33.2 + Node 24, `pnpm install
      --frozen-lockfile`, `vitest run --coverage` (`@vitest/coverage-v8`, V8
      provider, text + lcov). **lint**: the six `make lint` commands, one step
      each. Both suite jobs write their line coverage into the run summary
      (`$GITHUB_STEP_SUMMARY`, parsed in-line with python3 — no third-party
      action, no token) and upload `coverage.xml` / `lcov.info` as artifacts.
      `concurrency` cancels superseded runs per ref, `permissions: contents:
      read`, timeouts 25/15/15 min, no secrets anywhere. Coverage as measured
      locally on the same commands: server 96.45 % of lines (13956/14469,
      89.67 % of branches; 3718 passed, 2 deselected, 10 m 32 s), client
      95.78 % (2863/2989).
      README gained a status badge and a "Continuous integration" section;
      architecture.md §10 and its decision log record the shape..
      Verified 2026-09-18 (orchestrator): shipped as 15edf19; the first GitHub run
      (35337571043) was green — client and lint in ~1 min each, the server suite
      in 8.5 min against a postgres:18 service; local coverage 96.5 % server /
      95.8 % client lines; actionlint clean; server job timeout raised to 35 min
- [x] Final docs sweep: spec, architecture, roadmap, README all current.
      Done 2026-09-18: a Writer reconciled spec.md, architecture.md, README.md
      and deploy/README.md with the code (LLM provider chain, one uvicorn
      worker, `catalog_refresh`, CPX22 host, `ingest_file` as a function, the
      full router/page/Makefile lists, five missing env vars, the compose
      invocation with the host override, worker capacity table, demo-account
      section, CLI flags) and ran out of budget before this file; the
      orchestrator finished roadmap.md by hand. Verified 2026-09-18
      (orchestrator): every correction spot-checked against the code
      (`--workers 1`, `INVITE_RATE_LIMIT_PER_IP`, `CATALOG_REFRESH`, the CPX22
      decision line); no code changed
- **DoD:** "finished product" — every FR in spec.md is implemented or
  explicitly marked out of scope; owner has used it daily for two weeks
  without manual intervention.

### M18 — Travel: downloads, the iPad app, a date-exact schedule
Asked for by the owner on 2026-10-04, ahead of M17 ("so I can use Arc when
travelling"). Built and verified on dev; deployed only on the owner's word,
because the professor may be grading on production and Tribunal, SectorWatch
and Audiosey share the host.
- [x] **Schedule shows only what airs on that date** (FR-C3, owner
      2026-10-04): a show that has ended, or one that starts in a later week,
      is in no day column of the current view; every column is one calendar
      date in the user's timezone. The view runs from Monday of this week to
      six days ahead; a finale is on the date it aired; the season's finished
      shows stay in Browse and the hero pool (`ended`); shows not yet started
      are listed beside the grid with "Starts 14 Oct". Verified 2026-10-05
      (orchestrator): Writer → Validator (9 criteria pass, 6 defects found) →
      fix loop; in Chrome on a fresh database holding the real Fall 2026
      catalogue the page opened on Sun 4 Oct / Mon 5 / Tue 6 with that week's
      premieres on their dates and 13 dated days in the response; server suite
      3906, lint clean.
- [x] **Download an episode as an MP4 file** (FR-S7, step 1 of "download to
      device"): a Download control on a ready episode saves the prepared
      rendition — subtitles already burned in — as one file, with no
      re-encode. Session required, path derived from the episode id, off for
      the demo account. `GET /media/{id}/episode.mp4` is the rendition's own
      init segment and segments joined in playlist order, with Range, a strong
      ETag and If-Range, so the in-app downloader uses the same route.
      Verified 2026-10-05 (orchestrator): Writer → Reviewer (no blockers; a
      500 on an over-long Range number and path re-resolution during a long
      stream fixed) → with curl against a real 476 MB rendition: body
      byte-identical to the file Apple's `avmediainfo` reads, 206/416/400,
      401 anonymous, 403 demo on GET and HEAD; Download chip seen on the Show
      page. Still the owner's to check: the saved file playing on an iPad.
- [x] **Installable iPad web app** (FR-U1): `vite-plugin-pwa`, standalone
      display, opaque icons, install hint, safe-area and touch pass at iPad
      sizes. Not a native app (spec §8). The service worker serves the app
      shell only and never `/api` or `/media`. Verified 2026-10-05
      (orchestrator): production build emits `sw.js` and the manifest at the
      root; in Chrome on a preview of that build the worker registered,
      precached the shell, controlled the second load, served the shell with
      the server stopped and let `/api` fail through to the network. Still the
      owner's to check on an iPad: the hint, Add to Home Screen, touch sizes,
      the 820 px toolbar.
- [x] **In-app offline** (step 2): the installed app keeps chosen episodes on
      the device, plays them in Arc's own player with no connection, and sends
      progress (and so MAL) when it is back online. Design ported from
      Audiosey (owner, 2026-10-04).
  - [x] Offline progress queue and `POST /api/sync` (FR-S8): records are kept
        on the device and replayed on reconnect; a completion is never
        coalesced away, a rejected record is kept and shown, records belong to
        their user; `watch_progress.unmarked_at` (owner 2026-10-05, revision
        4e76a09e547c — **must run on the host at deploy**) keeps an old
        offline completion from undoing a later un-mark. Verified 2026-10-05
        (orchestrator): Writer → Reviewer (2 blockers, 8 should-fix) → fix
        loop; in Chrome with the API stopped four reports queued as one
        completion plus the latest position, survived a reload and synced on
        reconnect; live against the API a completion older than an un-mark
        answered `stale`, a newer one `applied`, another account's batch 409.
  - [x] Episodes kept on the device (FR-S9): "Keep offline" on a ready
        episode downloads it in ranged chunks into the browser's private file
        system, the Downloads page (account menu) lists, pauses, resumes and
        deletes them, the player plays the device copy with or without a
        connection, and the app opens signed in with no network. Each account
        sees only its own downloads; a session loss forgets the remembered
        user; a sign-out made offline is completed on reconnect. Verified
        2026-10-05 (orchestrator): Writer → Reviewer (1 blocker, 11
        should-fix) → fix loop; client suite 964, lint clean, build with the
        worker chunk precached; in Chrome a real 476 MB episode was kept
        byte-identical (SHA-256 matched the server's file), pause-then-delete
        mid-download left no file behind, and with the server stopped the app
        stayed signed in, Downloads rendered and the player opened the device
        copy. Then the whole flow in Playwright's WebKit 26.6 with an iPad Pro
        profile and a persistent profile: install hint shown, episode kept
        (worker and OPFS under WebKit), the device copy played with a finite
        duration (1420.1 s) and sought to 20:00 in 231 ms, 1:00 in 59 ms and
        23:00 in 51 ms; with the server stopped the app opened signed in,
        played to the completion mark and queued one completion plus the
        latest position, the Show row read "Watched · pending sync", and on
        reconnect the queue emptied and the server held the episode completed
        with the list at 1. A private (non-persistent) WebKit profile has no
        OPFS: "Keep offline" fails there with a visible "Try again" state.
        **Still the owner's to check on a real iPad:** the same flow in Safari
        from the Home Screen, persistent storage, and the MAL log.
- [x] **Measurement: what not burning subtitles in would buy** (owner
      2026-10-04, after trying webtor.io). Measured 2026-10-04 on a 1080p
      SubsPlease episode, 2 threads: burn-in is about 2 % of the encode
      (48.9 s against 47.7 s for a 2-minute excerpt); copying the H.264 video
      and re-encoding only the audio takes 17.5 s for a whole episode but keeps
      the source's 8.2 Mbit/s (1.4 GB against about 455 MB). Burn-in stays; a
      copy-video "play now" path is the owner's decision and is open.
- **DoD:** each item verified by the orchestrator on dev and on a real iPad
  by the owner; spec/architecture current; suites green; deployed.
- Deployed 2026-10-05 17:53 UTC as 6c4a48e (owner: "then we deploy and test on
  my ipad"); database backed up first, migration 4e76a09e547c applied, head
  confirmed; `/api/health` clean, the service worker and manifest served
  `no-cache`, the new routes answer 401 without a session; Tribunal, Audiosey
  and SectorWatch answered 200 after Caddy was recreated. The owner's iPad
  check is what remains.
- [x] **One offline button, no "Save file"** (owner, 2026-10-05, during the
      iPad check): the file link is gone from the UI (the MP4 route stays as
      what Keep offline downloads through); a shared icon button — arrow,
      progress ring, check, with a menu to remove the copy — sits on the Show
      row and in the player's top bar. A download that finishes while the
      episode streams does not swap the source; the copy being played cannot
      be removed from the player. Verified 2026-10-05 (orchestrator): client
      suite 982, lint clean, build ok; the Writer's WebKit screenshots of the
      row and the player at iPad landscape and portrait read.

### M19 — Trips and small offline copies
Asked for by the owner on 2026-10-05 after the iPad check of M18: "if i want
to download the whole season for a flight, i should have the ability", and a
700 MB episode is too big to keep. Plan: `notes/design/m19-trips-offline-copies-plan.md`
(Plan agent, owner decisions applied). This relaxes "never fetch whole
seasons" for a bounded, explicitly requested trip (FR-A12).
- [x] Small offline copy on the server: `offline_encode`, `offline.mp4`
      (FR-P6). 720p H.264 CRF 26 by default — measured 2026-10-05 at about a
      quarter of the rendition (97 MB against 369 MB on the sample, VMAF 90.4).
- [x] Small copy on the device: Keep offline uses it, "Preparing on the
      server", full-size fallback, codec check (FR-S9).
- [x] Trips on the server: request, cancel, acquisition, trip-only episodes
      that never become streamable, source deleted once the copy is made
      (FR-A12).
- [x] Trip packs for finished shows (FR-A4, FR-A11).
- [x] Delivery and deletion: confirm, settle, expiry (FR-T7).
- [x] Trips on the device: Show control, auto-keep, Downloads group.
- **DoD:** a 12-episode trip of a finished show takes one pack with 12 files
  selected; trip-only episodes never show as ready or play from the server;
  the iPad keeps them with Arc open, plays them offline and syncs progress and
  MAL on reconnect; the server holds no trip bytes after confirmation; the demo
  account is refused; the copy is about a quarter of the rendition, measured;
  suites green, lint clean, docs current; verified on dev and on a real iPad by
  the owner; deployed.
- Verified 2026-10-06 (orchestrator). Each of the six tasks went Writer →
  Reviewer → fix loop (T1: 7 should-fix; T3: 1 blocker — a trip could flip and
  delete a held show's own want — plus 7; T4: 6; T5: 4; T2/T6: validated by
  the orchestrator). Owner decisions during the build: H.264 default; a
  trip-only episode's source goes as soon as its copy is made; cap 50; the
  look-ahead does NOT skip delivered trip episodes ("what if I … wanna watch
  it on my Mac?"); a copy is held while a device is still fetching it and a
  trip ends at its last confirmation. Final pass on the finished tree: server
  4213, client 1103, lint clean, build ok. Live in WebKit (iPad profile) on
  the isolated check environment: Keep offline on a ready episode → the
  server made a 114.9 MB 720p copy (against a 455 MB rendition), the device
  took it byte-identical and played it offline with subtitles intact; a
  2-episode trip → "preparing" 0→97 % → available → auto-kept and confirmed
  by the device within 3 s → settle kept the copy of the ready episode as
  designed → cancel left the delivered row and cancelled the pending one.
  Not exercised live (tests only, Reviewer-probed): fetching trip episodes
  from torrents, the pack selection, and the deletion of a trip-only source.
  Deploy carries migrations 2abfab654407 and 811a128415cc.
- Deployed 2026-10-06 03:22 UTC as 45e9837 (owner: "deploy when its all done
  and verified"): database backed up first, both migrations applied, head
  811a128415cc confirmed; `/api/health` clean; `offline.mp4` and `/api/trips`
  answer 401 without a session; the live bundle carries "Prepare for a trip";
  the `offline/` data directory appeared; no warnings or errors in the first
  minutes of logs; Tribunal, Audiosey and SectorWatch answered 200 after
  Caddy was recreated. The host's `.env` sets no `OFFLINE_*`, so the defaults
  apply (H.264, 720p, CRF 26). The owner's iPad trip is what remains.

### M19.1 — After the first real trip (2026-10-06)
- [x] **Well-seeded trip packs and no indexing of in-flight files** (owner:
      "Tried to bulk download for a trip, download stalled"): a trip takes a
      pack only with ≥ `trip_pack_min_seeders` (10) seeders and never when the
      best single has 3× as many; a trip pack that stalls with nothing
      delivered is deleted and its episodes go straight to singles; thin or
      stopped packs are never re-attached for a trip. The library scan reads
      the torrent tables and skips files still downloading (qBittorrent
      pre-allocates them at full size; 21 empty files of the stalled pack had
      reached the Review queue with an LLM suggestion each) and prunes such
      rows. Deployed 2026-10-06 as 6938fba; the host's first scan removed the
      21 rows.
- [x] **Numbered sequels** (owner: "the review in arc could not match the
      torrent to anime properly, even though it was matched correctly by
      gemini"): a sequel entry whose title ends in a bare 2–9 is read as that
      season by the matcher and the Nyaa query builder when it has a PREQUEL
      relation. Corpora 259→265 and 20→26 cases, acceptance 89→95 of 102
      auto-linked.
- [x] **Manual release choice** (FR-A13, owner: "a way for me to manually add
      or change the torrent if needed"; every account except demo; candidates
      or a pasted Nyaa link/magnet; replaces the running download): "Change
      release…" on an episode row and "Choose pack…" on the trip panel.
      Reviewer (security focus) found a parser hang, a title-check bypass for
      pasted torrents, other-show results being choosable, long requests with
      weak rate limits, orphan torrents on failure and a search/manual race —
      all fixed with tests. Migration f1a6d3c08b52 (`torrents.manual`).
- [x] **Season marks that disagree are ambiguous** (found on the re-requested
      trip: `… S04E11 … (Mairimashita! Iruma-kun 2nd Season …)` was taken for
      season 2 because the later mark won): the parser reports the conflict,
      the Nyaa filter refuses the release ("names two seasons (4 and 2)"), a
      pack file so named maps to no episode, and such a file goes to review.
      Corpora 265→269 and 26→27.
- [x] **Device writes that fail pause instead of failing** (owner, on the
      road 2026-10-07: "Episodes 17+ failed download to device" — the iPad's
      disk was full while the browser still reported 32 GB of allowance, and
      every write threw `InvalidStateError`): a refused write re-opens the
      file and retries on a fresh worker; if it still fails the record pauses
      as "out of space" and holds the queue; a background suspension pauses as
      "interrupted" and resumes on the next nudge or trip tick; the trip card
      caps the count by the browser's reported room and says it is only an
      estimate; a halted download no longer blocks a later delete. Client
      only; client suite 1138, lint and build clean (orchestrator). Not
      verifiable without a real iPad: that the second attempt on a full
      device really pauses rather than loops.
- [x] **From the road, 2026-10-08** (owner on an iPad): (1) a file in Review —
      `… Kikansha no Mahou wa Tokubetsu desu - 13` fetched by the absolute
      rule for S2E1 — had been capped as ambiguous because its own prequel
      counted as a rival show; a prequel offered a number past its finished
      count no longer caps, a prior corroborated by the absolute arithmetic
      auto-links, and a number past a finished show's count never auto-links
      (review instead). (2) Device copies are removed once watched AND the
      completion has reached the server (switch on Downloads, per-episode
      Keep; owner: "shouldn't downloaded episodes be automatically deleted
      once watched?"). (3) The player resumes from the newer of the device's
      and the server's position (`PlayInfo.resume_at`; "Is there no continue
      watching from the same spot for local videos?"). (4) Watch Now's
      Continue watching lists episodes only the device holds, marked "On this
      device" ("no watch back in the Home Screen with time"). Verified
      (orchestrator): server 4433, client 1194, lint clean, build ok.
      (5) Follow-up the same day ("Will it remove the already watched
      episodes?"): the device reconciles its unmarked copies against
      `GET /api/progress/completed` on launch, sign-in and reconnect (at most
      once per 10 min), marking a copy watched only when the completion is no
      older than the copy, so a deliberate re-download of a finished episode
      stays; Keep and a queued outbox entry still block removal. Verified
      (orchestrator): affected server tests 203, client 1205, lint clean,
      build ok; deployed 2026-10-08 as 8557e3c (head f1a6d3c08b52, four
      sites 200, endpoint 401 anonymously).
- Verified 2026-10-06 (orchestrator): full pass server 4393 (after the season-mark fix), client 1116, lint
  clean, build ok. Note: commit 6938fba carried a half-applied `manual_stall`
  hunk without its column; it is completed by this deploy (the stall path was
  the only one affected, and no stall fired in between).

### M20 — On-demand playback: remux, just-in-time fetching, delete after watching
Owner decisions of 2026-10-13 (design note `notes/design/m20-on-demand-remux-plan.md`,
plan `notes/design/m20-implementation-plan.md`). After a binge from trip copies
made the box re-download and fully encode five episodes already on the iPad,
the owner changed how Arc thinks about storage and timing: the streamed
rendition **copies the source's video and converts only the audio, with text
subtitles (WebVTT) instead of burn-in** (burn-in stays as the fallback for
sources Safari cannot play); **one episode is ready per watcher** (N = 1) plus
**one more fetched at the halfway mark** of the current one; an episode's
files are **deleted after everyone who wanted it has watched it**, after a
grace in hours, unless the user **pins** the show; and the look-ahead **skips
an episode already sitting unwatched on one of the user's devices**, which
another device can still fetch on demand. Trips and small offline copies are
unchanged.

Every open question in the plan's §4 was approved with its recommendation:
play on demand only for window-covered episodes (window ∪ prefetch ∪
device-held; item 5); playing before the match only when the in-flight name
pre-matches at the auto-link threshold (FR-L4 exception, item 6); no
full-size file for a rendition with text subtitles (FR-S7 stays for burn-in,
item 7); about 2.8 GB held per episode for hours, with the source-free small
copy deferred to M20.1 (item 8); the production `look_ahead_n` row moved
2 → 1 only where it is still 2 (item 9); Keep offline on a not-ready episode
only inside the window (item 10); `WORKER_CONCURRENCY` 3 on production (item
13); floor eviction may take pinned shows and episodes in grace,
least-recently-watched first, never anything with a live want (item 14);
sequential download for all streaming singles (item 15). The small calls
approved with them: the prefetch while watching offline catches up on
reconnect; `watched_grace_hours` 6 (0..168); a pin keeps source and rendition;
EVENT playlists with a server `EXT-X-START` and a manual Chrome and iPad
check; the ASS filtering heuristics of T1; a 14-day device-holding TTL; the
seeder warning on the first fetch as well as on a re-fetch; pins refused for
the demo account; deploy while acquisition is paused and resume on the
owner's word.

- [x] T0: Settings, roadmap section and seed migration — verified 2026-10-13
      (orchestrator): migration a7d2e5c9f318 read by hand (constants only, ON
      CONFLICT insert, 2 → 1 guarded both ways), single alembic head, 64 settings
      and migration tests, Writer's full runs server 4541 / client 1206 (client
      re-run by the orchestrator), make lint clean. No separate Validator: a
      data-only task the orchestrator checked line by line (small call).
- [x] T1: Pure media helpers: copyability probe, remux arguments, ASS/SRT → WebVTT
      — verified 2026-10-13: Validator PASS with 16 adversarial cases and a real
      ffmpeg 9 run of the generated vector (VOD from a file, EVENT from stdin)
      on two library episodes; its two findings (fixed EVENT TARGETDURATION,
      SRT tag stripper) fixed and re-checked; 56 tests, ruff/format/mypy clean;
      committed aa54283.
- [x] T2: `remux` job for complete files, VOD subtitle rendition, burn-in fallback
      — verified 2026-10-13: Validator PASS with a real end-to-end remux of a
      library episode (23.7 min remuxed in 4.1 s, 237 segments, every known
      cue in the right vtt segment, MPEGTS offset = first video PTS) and 15
      adversarial cases; Reviewer (no blockers; fixed: a burn-in encode and a
      remux never share a directory, vtt/subs.m3u8 no longer immutable,
      deferred stage + prepare_note, force survives dedupe, REMUX_TIMEOUT 600 s,
      missing subs.vtt = no text track); orchestrator: rebased onto T4
      (migration caf1811e8ee6 after 603a536051f9), full server suite on the
      merged tree 4716 passed + 1 merge-induced test-helper clash fixed and
      re-run (28 migration tests), lints clean; merged 87ff43f.
- [x] T3: Player, part 1: subtitle track, safe duration, start position —
      verified 2026-10-13: Validator PASS (8 adversarial Vitest cases; every
      duration call site in Player passes the live flag; the C8 case proven:
      a live element reporting 300 s never completes before 0.9 × the
      server's 1440 s); follow-ups done (not-ready → subtitles null on both
      branches, memoised preference); orchestrator: client 1238, playback/
      demand/remux-stream tests 148, eslint/tsc/prettier/ruff clean, mypy on
      the whole package clean (after a one-line fix to T4's _live_want,
      1d4974b); merged d90a181. Real Safari cue rendering is left to the
      T7 iPad check.
- [x] T4: Window rules: N = 1, halfway prefetch, device-copy skip, play on demand (server)
      — verified 2026-10-13: Validator conditional PASS (11 adversarial pg cases;
      repeated demands cannot walk a season; cross-user isolation) and Reviewer
      (no blockers; fixed: a demanded want now ends when it leaves the covered
      set, a shared advisory lock between demand and the reconciler, upsert on
      concurrent demands, holdings lock + 14-day purge + 10 devices per user,
      the prefetch never takes a K slot, pending beats offline_only for a
      demanded trip episode); orchestrator: rebased onto T8 (migration
      603a536051f9 after 911eca1dfc62), full server suite on the merged tree
      4647 passed, 3 skipped, lints clean; merged 0350852.
- [x] T5: Device reporting and play-on-demand UI (client, non-live) —
      verified 2026-10-13: Validator PASS (12 adversarial cases; the IndexedDB
      v3 → v4 upgrade creates only the missing `meta` store and never drops a
      record; two tabs, a 500, a 600-id set, a user switch, offline, the
      reconciler race); fixed: the /play poll stops on error, up to three
      polls through a 404 after an accepted demand, the cap keeps the newest
      ids, a failed launch report retries on reconnect; orchestrator: client
      1279, server show/demand/catalogue/playback/migration tests 228,
      eslint/tsc/prettier/ruff/mypy clean; merged f539a7a. Small call:
      opening the player on a pending episode counts as a demand.
- [x] T6: Progressive remux on a growing file (server) — verified
      2026-10-14: Reviewer (one blocker: the completion guard switched off
      when the MKV header had no duration — fixed, a live remux now refuses
      such a head and the guard refuses instead; plus pad-file alignment,
      first-segment timestamp probe, head doubling to 64 MiB, drain timeout,
      no serving before the first segment, .new/.old swap on restart,
      remux never deletes under a running live job, idle cap 12, the
      /demand gate moved out of the request path); Validator FAIL → PASS: a
      real end-to-end live remux (real ffmpeg, stubbed qBittorrent at 8 MiB
      per 0.5 s over a cloned episode, 25 playlist fetches, adoption in
      0.39 s with no second ffmpeg, 36 requests across adoption with zero
      404s) first showed EMPTY live subtitles (ffmpeg buffered the whole ASS
      until exit) — fixed with -flush_packets 1 and a slow test proving the
      file grows mid-run; 12 adversarial pg cases incl. a hidden pad file and
      the MAL guard matrix; TARGETDURATION fixed at 8 for Safari's seekable
      lag; orchestrator: rebased onto T5, full server suite on the merged
      tree 4894 passed, ruff/format/mypy(arc) clean; merged 0f9eda3.
- [x] T7: Player, part 2: live playback (client) — verified 2026-10-14:
      Validator FAIL → PASS with a real Playwright WebKit run on both the
      hls.js and native-Safari paths (starts at 0 not the edge; the front
      bar advances; a seek past the front waits and jumps; no reload across
      adoption; 13 adversarial Vitest cases); fixed: a stale element duration
      after adoption could complete early (now the expected duration holds
      until the element reports ≥ 90 % of it), native Safari back-seeks near
      the front were dropped (seeks now follow the further of the seekable
      range and the playhead), device copies show no live UI, pending resume
      reports the target, a target past the real end resolves to the end;
      orchestrator: rebased onto T6 (FR-P8 server and client parts merged by
      hand), client 1335, eslint/tsc/prettier clean; merged fcc71b6. Small
      call: the live few-seeders line uses a fixed threshold of 3. Still owed:
      the owner's real-iPad check.
- [x] T8: Delete after watching, pins, disk-floor eviction — verified
      2026-10-13: Validator PASS (11 adversarial pg cases incl. a disk that
      never moves and a stuck client) and Reviewer (no blockers; four
      should-fixes: a later completion no longer cuts another user's drop
      grace short, the floor never evicts an episode played in the last 30
      min, hold (c) has a 30-min floor even at grace 0, the preview shows
      floor evictions) all fixed and re-run; orchestrator: 141 retention/pin/
      migration tests, Writer's full runs server 4571 / client 1216, lints
      clean, one alembic head 911eca1dfc62; merged e9a74b9. Small calls:
      floor order by last played, serving hold capped at 6 h.
- [x] T9: Remembered release and seeder warning — verified 2026-10-13:
      Validator PASS (12 adversarial pg cases incl. a manual choice beating
      the remembered one and a re-fetch the client already holds complete)
      and Reviewer (no blockers; a dead re-fetch cannot loop; fixed: any
      stall of a re-fetch searches at once, a re-fetch with progress is never
      cut by the 15-min rule, only finished releases of non-failed episodes
      are remembered, a held pack beats the remembered release, evicted rows
      excluded from the poll and pruned after 180 days, pack seeders follow
      the tracker); orchestrator: rebased last in the chain (244fbc2111f9
      after caf1811e8ee6), full server suite on the merged tree 4781 passed,
      client 1243, lints and whole-package mypy clean; merged 1f6868a.
      Small calls: REMEMBER_DAYS 180; the remembered-but-unfinished rule.
- [x] T10: Integration and DoD pass — verified 2026-10-14 (orchestrator ran
      the flow test and the migration tests: 30 passed in 13 s; make lint
      clean): tests/slow/test_m20_flow.py drives demand → sequential add →
      live EVENT playlist with cues → adoption with exactly one ffmpeg →
      ready on the same URLs → completion with exactly one MAL write →
      deletion after the grace leaving an evicted row → re-demand re-adds
      the same hash with zero Nyaa calls, all with the real ffmpeg; alembic
      one head 244fbc2111f9, head → a7d2e5c9f318 → head clean; docs
      reconciled (one FR-P8, remux-by-default wording, §10 test layers,
      deploy README env table + WORKER_CONCURRENCY=3). Branch head: full
      server suite 4897, client 1335, make lint clean.
- **Status 2026-10-15: MERGED AND DEPLOYED.** Course graded (99) on
  2026-10-15; the owner cleared the demo account (user deleted with its
  rows, its two demo-only One Piece episodes removed by `delete_episode_files`,
  4.3 GB freed) and gave the word. Final run on the branch head before the
  merge: server 4898 passed (1 deselected), client 1335, `make lint` clean.
  `main` fast-forwarded 8557e3c → 00102d9 and pushed; production: backup
  `arc-20261015T062633Z.sql.gz`, `WORKER_CONCURRENCY=3`, `make up`,
  `alembic current` = 244fbc2111f9, health clean, worker up with
  concurrency 3, acquisition resumed 06:28 UTC (the held search for
  anime 273 ep 2 started downloading at once — the first episode to go
  through the remux path in production). Left: the owner's real-iPad check
  (Safari cue rendering, live play, pending seeks); findings are fixed on
  main from here.
- DoD: each task Writer → Validator (→ Reviewer where the plan says) →
  orchestrator verification; suites green; lint clean; alembic single head;
  manual iPad check for T7; deployed from branch m20-on-demand after merge to
  main on the owner's word.
- **Owner's real-iPad check, 2026-10-18:** direct streaming "works great, well
  above my expectations" — speed, subtitles and quality all good. Three
  findings, fixed on main as M20 follow-ups:
  - [x] **Next season at the end of a season** (owner approved 2026-10-18):
    the last episode of Iruma-kun 2 offered no Next because `PlayInfo.next`
    only knows the same show. Offer the sequel's episode 1 (the SEQUEL
    relation resolved to a catalogue row) on the end-of-episode overlay and
    the Next glyph; pressing it activates a dormant entry (FR-A9 touch) and
    demands the episode (FR-A14). No special prefetch: an active sequel's
    episode 1 is already inside the ordinary window (owner informed
    2026-10-18; the one edge is a full slot cap, where the press's demand
    still fetches it). Shipped as b465d71…a7a7e4b (Writer + Reviewer: no
    blockers; fixes — a non-wanting dormant entry is never written by the
    press (MAL non-negotiable), the season ends only at a stated count,
    only TV / TV short / ONA sequels count, one shared press for overlay and
    glyph, "hasn't aired yet" wording). Verified by the orchestrator
    2026-10-18: diff read, targeted tests 152, full server 4931 passed,
    client 1361, `make lint` clean on main. Owner 2026-10-18: the offer stays
    episode 1 even when the sequel was started before — a rewatch would
    otherwise skip the whole season. Confirmed live on the iPad: the toast
    appears in the installed app (element fullscreen refused on iPadOS 27).
  - [x] **Touch tap toggles the controls, never pauses** (owner approved
    2026-10-18): on the iPad a tap with the controls showing paused the
    video. Touch: tap toggles chrome, double-tap fullscreen, play/pause via
    the button. Mouse unchanged. Shipped as a74aac1 (Writer; the hide waits
    the double-tap window and yields to anything holding the chrome open;
    also fixed: a finger's `pointerdown` + `touchstart` pair read the chrome
    state twice, so every tap looked like a tap on shown chrome). Verified
    by the orchestrator 2026-10-18: diff read, client 1340 passed, `make
    lint` clean on main.
  - [x] **Fullscreen on the iPad**: the button does nothing in the installed
    app and the status bar never hides. Owner 2026-10-18: handing the video
    to Apple's native player is **not acceptable**, and a CSS
    pseudo-fullscreen is "a bad compromise" — Arc's overlays stay and
    fullscreen remains the browser's element fullscreen. Shipped as
    3605e7d/3a1ceeb: the request tries the standard API then Safari's
    prefixed one, listens to both change events, and a refusal (rejection,
    or no fullscreen element within 500 ms) shows "Fullscreen isn't
    available in this window. Open Arc in Safari for fullscreen." instead of
    doing nothing. Verified by the orchestrator 2026-10-18: diff read,
    client 1361 passed, lint clean. Still open on the device: whether the
    installed app on iPadOS 27 grants element fullscreen at all, and whether
    the iPad is in Windowed Apps mode (status bar shown for every app) —
    the owner's next check tells.
- **M20.2 — Slow swarms (owner 2026-10-20).** Iruma-kun 3 (finished,
  2022): its 12-seeder singles took 39–126 minutes to arrive behind the
  Mullvad exit (no inbound peers, by design) while the SubsPlease season
  pack had 76 seeders and current-season shows arrive in ~2 minutes. Owner:
  the VPN stays; seeders may beat the single-versus-batch rule; look-ahead
  goes back to 3 "only on shows that have no seeders anymore".
  - [x] **T0 settings plumbing** (ca9580a): `batch_prefer_ratio` (3, 0..20,
        0 = never), `slow_swarm_seeders` (20, 0..500, 0 = never),
        `look_ahead_slow` (3, 0..10); lenient readers, one-query
        `window_rules`, validators, data-only revision c4b8e1f2a9d6, Admin →
        Rules fields, FR-D2. Verified by the orchestrator 2026-10-20: 286
        targeted server tests, Admin.test.tsx 69, `make lint` clean.
  - [x] **A — a well-seeded pack beats a thin single** (FR-A4/FR-A11): on a
        finished show with `batch_fallback` on, a pack covering the episode
        with ≥ `batch_prefer_ratio` × the best takeable single's seeders and
        ≥ 4 seeders is taken file by file instead, in the packs' existing
        rank order; never a dubbed pack over a subbed single, never below the
        fallback resolution, the trip thin-pack floor still applies; a pack
        that fails to start falls through to the single in the same run; a
        stalled preferred pack that handed nothing to the library retries at
        once (the hash barred, so the single). Batch forms are asked beside
        the singles on a finished show (≤ 3 cached requests). Shipped as
        ff8bdc1 (Writer; Validator PASS on all nine criteria with twelve
        extra tests; Reviewer: no blockers, fixed — the no-single fallback is
        gated on `not ranked` so a barred single never admits any pack, a
        range-less pack that misses the episode is not tombstoned on the
        preferred path, a manual pack keeps its "release you chose stalled"
        ending, a pack that already handed the library a file still retries
        its pending episodes). Verified by the orchestrator 2026-10-20:
        diff read, targeted 651, full server 5060 passed on merged main,
        client 1362, `make lint` clean.
  - [x] **B — deeper look-ahead for thinly seeded shows** (FR-A1): a show
        whose newest torrent row with a seeder count recorded fewer than
        `slow_swarm_seeders` keeps `max(look_ahead_n, look_ahead_slow)`
        episodes ahead; derived at each `compute_wants`, stored nowhere;
        prefetch, device skip, cap and dormancy unchanged; an in-flight want
        is never cancelled merely because the show stopped counting as thin.
        Shipped as eb4be88 (Writer; Validator PASS on all six criteria with
        eight extra tests; Reviewer blocker fixed — a `searching` want is
        not kept, since it would keep FR-A6's retry loop alive and could
        start a download outside the window days later; N = 0 stops
        in-flight downloads too). Verified by the orchestrator 2026-10-20:
        diff read, targeted 228, full server 5060 passed on merged main,
        `make lint` clean.
  - DoD: Writer → Validator → Reviewer (acquisition) → orchestrator
    verification for A and B; full suites green; lint clean; single Alembic
    head; deployed; a production check on Iruma-kun 3 (the next episode's
    search picks the pack, and the show's window is 3 while its newest row
    is thin).
- **M20.3 — Sharper copies, many trips (owner 2026-10-28).** The 720p
  H.264 CRF 26 trip copies looked soft on the iPad. Measured on the real
  Iruma-kun 3 source (SubsPlease 1080p, 8 Mbit/s, 24.5 min): 720p H.264
  CRF 26 = 227 MB (matches production's copy within 2 %), 1080p H.264
  CRF 28 = 315 MB at 1.8× the encode time, 1080p HEVC CRF 28 = 254 MB at
  3.8×. Owner: "make the change" (the recommended 1080p HEVC CRF 28),
  "order all the episodes in the current trip to switch to the new
  settings", and "let me start as many trips as I want, granted I have
  enough place in my iPad".
  - [x] **T0 production settings** (no code): `OFFLINE_CODEC=hevc`,
        `OFFLINE_HEIGHT=1080`, `OFFLINE_CRF=28` in the host's `.env`,
        stack restarted 2026-10-28 17:10 UTC (health 200; the worker reads
        them; episode 15 of trip 4 encoding as `libx265 -preset fast -crf
        28`). Episodes 12–14 had already been made at 720p. First HEVC copy
        measured: episode 15, 262 MB, 51.5 min on the 2-core host (3090 s;
        4.0× the 720p encodes' 10–13 min), `hvc1`, level 4.0, 1.32 Mbit/s
        video — the 254 MB / 3.8× estimate held.
  - [x] **A — codec string by height; stale copies re-made** (FR-P6,
        FR-A12): `codec_string(codec, height)` (HEVC L93/L120/L153, H.264
        4.0/5.1); `trips/remake.remake_stale` + CLI `remake-copies --trip
        ID | --all` removes a trip's copies whose `settings_key` is not the
        host's, re-pends delivered rows the device still holds (released,
        cancelled and expired rows untouched) and queues a reconciliation;
        `TripEpisodeOut.etag`; the device replaces a held small copy whose
        ETag changed (`adoptTrip`). Docs: FR-P6/§5.3b no longer say 720p /
        100 MB. Shipped as f4d924b (Writer; Validator PASS on all seven
        criteria, building the production shape on a real DB and running the
        CLI as a subprocess; Reviewer: no blockers, six should-fixes landed —
        a late confirmation of the old copy leaves the row pending instead
        of silently cancelling the swap, the fetch hold is respected, the
        copy-days clock restarts, other users' trips on the episode are
        covered, staleness compares the recorded codec/CRF/bitrate/height
        rather than the language-bearing key, watched episodes are skipped).
        Addendum 2659080: `--delivered-before ISO8601` also re-pends
        delivered, unreleased, unwatched rows whose copy the settle already
        took (production had settled episodes 13–14 an hour after delivery,
        leaving no record of how the iPad's files were made).
        Verified by the orchestrator 2026-10-28: diffs read, targeted 197,
        full server 5111 passed on merged main, client 1385, `make lint`
        clean.
  - [x] **B — any number of active trips per user, one per show**
        (FR-A12): partial unique index on `(user_id, anime_id)` where
        active (new revision), `GET /api/trips` list replaces `/current`,
        auto-keep over every active trip, show page refusal only for the
        same show, Downloads lists every trip; copy size estimate from the
        server (median of the last 20 ready copies with the current
        `settings_key`, fallback 260 MB) and the fit check subtracts the
        other trips' undelivered episodes. CLAUDE.md non-negotiable
        reworded. Shipped as 8bd7180 (Writer; revision 5d3e9a7c1b20 whose
        downgrade refuses while a user has several active trips; Validator
        PASS on all six criteria with five extra multi-trip edge cases;
        Reviewer: no blockers — the fit check now skips declined episodes,
        reserves only the missing bytes of a partial download, applies the
        margin on both sides, the estimate rides on `trip_limits` only and
        is skipped for the demo account). The Reviewer's open point — no
        server-side ceiling on how much one user's trips fetch — is the
        owner's explicit choice. Verified by the orchestrator 2026-10-28 as
        for A (one merge fix: two ETag tests passed a single trip to
        `autoKeep`).
  - [x] **C — production**: deployed 2026-10-28 19:35 UTC between two
        encodes (backup arc-20261028T185827Z, `git pull --ff-only` to
        0473e82, `make up`, `alembic current` = 5d3e9a7c1b20, health 200,
        no errors). `remake-copies --trip 4 --delivered-before
        2026-10-28T17:10:00Z` re-pended episodes 12 and 13 (2 stale, 2
        re-pended); episode 14 had been confirmed at 17:13 with a 720p copy
        made just before the restart, so a second run with `17:15:00Z`
        re-pended it too. Twenty seconds later the reconciler had episode 12
        (still `ready` in the window) queued for a new copy, 13 `matched`
        from the held pack and 14 `downloading` from it. The first HEVC copy
        is in the T0 line above.
  - DoD: Writer → Validator → Reviewer (A and B both touch
    acquisition/retention paths) → orchestrator verification; full suites
    green; lint clean; single Alembic head; deployed; trip 4's early
    episodes re-made and replaced on the iPad.
- **M20.4 — Pack hygiene: broken sources, phantom files (owner 2026-10-29).**
  Incident, trip 5 (Iruma-kun 4, episodes 1–10, started 03:03 UTC): the ten
  trip searches all chose the SubsPlease season pack and deadlocked each
  other for four minutes while qBittorrent was already downloading it; the
  library scan found the pack's pre-allocated files before Arc had any
  `torrents` row for the pack, linked seven of them, and the encoder ran on
  half-downloaded sources. Episode 1's copy (9.9 MB) passed validation
  because the truncated source reported no duration; 3, 6, 8 were refused as
  too short and 4, 9 as empty — all five left `failed`, their episodes
  `matched` to files that were partial and were then deleted when the owner
  re-chose the pack from the iPad. Separately, trip 4's episodes 13–14 (the
  M20.3 remake) attached to the held S3 pack whose files retention had
  deleted after the 720p copies: qBittorrent still believed it had them,
  reported the re-selected files complete, recreated one as 0 bytes, and
  went to `error`. Owner: "Fix you suggested approved, make it happen";
  the S4 trip must be ready to download at the connecting flight.
  - [x] **A — redo copies: repair command + automatic retry once** (FR-P6,
        FR-A12, FR-T3). `trips/redo.redo_copies(session, settings, *,
        trip, episode_ids | failed)`: for each episode drop the copy's file,
        remove the linked source through
        `retention.delete.delete_episode_files` (pack files given back, the
        episode reset), keep the copy row as `queued` with `redone_at`
        stamped (new column, one Alembic revision), re-pend a `delivered`
        row (`available_at` now, as the remake does, so a trip near its
        deadline does not expire mid-refetch), queue `compute_wants` so the pending trip
        row re-fetches the source; the link path then re-queues the encode.
        CLI `redo-copies --trip ID (--episodes N,N | --failed)`. Automatic:
        an `offline_encode` that fails on a *source* problem (probe returned
        nothing, no duration, duration shortfall) for an episode some active
        trip is waiting on, whose copy has no `redone_at`, takes the same
        path by itself once; a second failure stays `failed`. Validator
        refuses a source without a readable duration ("the source reports no
        duration") instead of skipping the length check. Owner's call
        2026-10-29: automatic retry once, re-fetching the source first.
  - [x] **B — packs: unknown directories, phantom completes, search
        storm** (FR-A11, FR-L1, FR-T3). `library.ingest.in_flight` treats
        every file under `downloads/batch/<hash>` with no `torrents` row for
        `<hash>` as unfinished. `_sync_batch_files` does not stamp
        `completed_at` for a file the client calls complete while the file on
        disk is missing or empty — it asks the client to recheck the torrent
        instead (`QbitClient.recheck`); `_poll_batch` rechecks a pack the
        client reports in `ERROR_STATES`, once per entry into the state. The
        trip-pack advisory lock in `search_release` is taken before any row
        of the episode or pack is written, so sibling searches wait instead
        of deadlocking (production logged ten `DeadlockDetectedError`
        retries at 03:05–03:07).
        Shipped (A) as abd231f…08894cd on top of 84fe855, merged 4c1cbf0:
        Validator PASS on A–G building the three production shapes on a real
        DB and running the CLI as a subprocess; Reviewer: no blockers, six
        should-fixes landed (source step first with `busy`/`client`/`held`
        skips, the re-fetch shows the episode's phase, copy file unlinked
        last, a retried job redoes instead of re-encoding a known-broken
        source, a finished single's release is rejected rather than
        remembered, structured probe result). (B) as eec515e…75d41b5, merged
        2972bb3: the deadlock reproduced on the old code and gone (sibling
        held `FOR UPDATE` on its episode while queueing on the pack lock;
        the holder's `torrent_files` inserts needed `KEY SHARE` on it — lock
        reordered, `FOR NO KEY UPDATE`); Validator conditional PASS → fixed:
        error-state phantoms limited to finished files, recheck cap 2 with
        10-min cooldown, sparse zero-filled files count as absent,
        `_complete_file` refuses them, manual chooser on the same lock rule.
        Orchestrator 2026-10-29: diffs read, merged main server 5193 passed,
        client 1385, `make lint` clean, head 8b6f2d4e1a73.
  - [x] **D — a trip belongs to the device that started it** (owner
        2026-10-30: "downloads are per user and not per device … we need
        this to be requesting-device only"). Yesterday every device with Arc
        open ran the trip auto-keep, confirmed and released the same rows,
        so copies settled after one device's confirmation never reached the
        iPad and re-made copies were fetched everywhere. `trips.device_id`
        (v4 UUID from the device, one Alembic revision; NULL = legacy,
        claimed by the first device that confirms or asks again);
        `POST /api/anime/{id}/trip` takes `device_id`; `TripOut.device_id`;
        confirm/release/again from another device → 409 `trip_other_device`;
        the client auto-keeps, reserves space for and offers controls only on
        its own trips, and shows other devices' trips as "Kept on another
        device". Cancelling stays allowed from any device.
        Shipped as 45812a7…86c9cb5, merged 8fbd3b4: Validator PASS on
        A–E (two devices on a real DB, full-table snapshots unchanged after
        every refusal, the hook over the real trips query); Reviewer: no
        blockers, fixes landed (operator `trip-device --trip ID --device
        UUID | --clear`, neutral "Checking this device…" until the id is
        read, Choose pack hidden on a foreign trip, Downloads wording for
        foreign-only trips, claim only after the active check, a
        concurrent-claim test). Orchestrator 2026-10-30: merged main server
        5234 passed, client 1404, `make lint` clean, head 3f7a1c9e5b42.
  - [x] **E — a held copy is never destroyed, and "delivered" means verified**
        (owner 2026-10-30, after episode 15 of trip 4 was lost mid-flight).
        Audit of the client found no automatic path that drops a downloaded
        file except the replace-on-new-copy; the likely chain was a record
        marked `evicted` (the launch reconcile treats ANY storage read error
        as "file missing") or `unreadable` (any media element error), then a
        tap on Try again, which truncates the file to zero BEFORE the server
        has answered — and the server had settled its copy an hour after the
        confirmation, so 404 and the bytes were gone. **E1 client:** the
        reconcile distinguishes "could not read" from "missing" (retry, never
        permanent on an error); a fresh run never truncates until the server
        has answered 206 once; replace drops the old file only after the new
        copy is secured; a media error marks a copy unreadable only after a
        second failure on a verified file; a trip record left "Waiting for
        the copy" after a 404 asks again; an on-device event log of the
        download manager's decisions (ring buffer in IndexedDB) with a
        "Send report" button that posts it to the server; SHA-256 computed
        incrementally while downloading and sent with the confirmation and in
        the holdings report. **E2 server:** `offline_copies.sha256` computed
        when a copy is made, published on `TripEpisodeOut`/`OfflineCopyOut`;
        the confirmation carries `{etag, sha256, size, device_id}` and is
        refused (409 `copy_mismatch`) when they do not match the copy, so the
        device re-downloads; holdings carry `{episode_id, etag, size,
        sha256}` per episode (old `episode_ids` still accepted); a delivered
        row whose owning device reports the episode missing is re-pended by
        the server; the settle KEEPS a trip's small copy until the episode is
        watched by the trip's user or the trip ends (owner: "keep only the
        small copy"), the full source still goes as soon as the copy is made;
        `POST /api/devices/{id}/report` stores the device's event log for the
        operator (`arc.cli device-report --device UUID`).
        Shipped: E1 (client) eaddc3f…671eb7a merged 65b8c54 — Validator pass 1
        FAIL (a whole file recorded failed/size, retried, 404, swept) and a
        Reviewer blocker (a failed record write at the end of a replace could
        lose both files) fixed; pass 2 PASS on the deletion invariant with
        two small defects fixed (log tagged by the record's account, release
        settles on 403/422). E2 (server) 52fdd9b…7d4865e merged c387444 —
        Validator PASS on all eight contract items; Reviewer blockers fixed
        (re-pend only on the detailed holdings shape; the trip-lifetime
        policy) and should-fixes landed (full-variant confirmation ignores the
        ETag, retention spares held copies, a held copy never pins its
        source, report body capped before parsing + Caddy 1 MB limit, hash
        the staged file under the job heartbeat). Policy (orchestrator's
        call 2026-10-30, **confirmed by the owner 2026-10-31**: "trips stay
        active until they are complete or the deadline hits; the small copy
        stays on the server until we get a watch confirmation, or the
        deadline"; `names.FINISH_ON_LAST_CONFIRM` stays off): a trip stays
        active until its deadline or cancel; a new trip on the same show
        ends one with nothing pending. Orchestrator 2026-10-30: merged main server 5290
        passed, client 1497/1498 (the one failure is the pre-existing
        timing-sensitive live-player seek test, green on re-run), lint
        clean, head a7c2e4f9d1b3.
  - [x] **F — a trip ends when its last episode has been watched** (owner
        2026-10-31: "the trip should end when the last episode has been
        watched"). An active trip ends `finished` (`ended_at` stamped) as
        soon as its user has `watch_progress.completed` on every one of its
        episodes, whatever each row's state (a `pending` row watched online
        counts and goes `expired` with the trip) and however many were
        delivered; a trip with no rows is left to its deadline. The check is
        the trip sweep's (`sweep.end_if_complete`, `trip_complete` pure,
        after the trip's `FOR UPDATE` lock, before `end_if_nothing_pending`),
        logged with reason "all watched"; a watch completion on an episode of
        one of the user's active trips queues the deduplicated `trip_sweep`
        (`progress.record_progress` → `rules.on_active_trip`). The same
        sweep's safety net settles the ended trip's copies. Starting the
        next trip on the show applies the same rule first; a completion
        during a running sweep queues one follow-up sweep; "watched" is one
        shared predicate (`rules.completed_by`, Arc completions only).
        Deadline and cancel ends unchanged; `FINISH_ON_LAST_CONFIRM` stays
        off; no schema or client change.
        DoD: pg tests — ends `finished` when all watched (before the
        deadline); stays active with one unwatched even if all delivered;
        pending-but-watched counts and its copy is settled; another user's
        watching does not count; deadline path unchanged; a completion
        queues `trip_sweep` only for an active trip's episode of that user,
        once, and one follow-up behind a running sweep; the next trip ends a
        fully watched one with a row pending; an un-mark before the sweep
        keeps the trip; a second sweep leaves a finished trip alone; full server suite green, `make lint` clean; Writer → Validator
        → orchestrator verification; deployed.
        Verified by the orchestrator 2026-10-31: Validator PASS (227 + 186
        existing trip/playback tests, 8 of its own incl. three two-session
        lock races and the 404 after the end), Reviewer no blockers (two
        should-fixes landed: next-trip path applies the rule, one follow-up
        sweep behind a running one); merged main server 5303 passed, client
        1498/1498, lint clean. Deployed 2026-10-31 17:06 UTC at 9766736
        (backup arc-20261031T170542Z, alembic a7c2e4f9d1b3 head, health 200,
        all four sites 200, no errors).
  - [x] **C — production**: A and B deployed 2026-10-29 11:34 UTC; the
        stopped-pack restart (f73ea7f) and D deployed 2026-10-30 06:40 UTC
        (8fbd3b4, head 3f7a1c9e5b42, health 200, backup first); trip 6 assigned
        to the iPad with `trip-device` at 06:41 before any client could claim it;
        E deployed 2026-10-30 08:55 UTC (e87d748, head a7c2e4f9d1b3, health
        200, all four Caddy sites 200, backup arc-20261030T085539Z); `redo-copies --trip 5 --failed` plus
        `--episodes 1`; after the S4 copies, `redo-copies --trip 4
        --episodes 13` (14 heals through the recheck); verify the iPad
        picks them up.
  - DoD: Writer → Validator → Reviewer (both touch acquisition/retention)
    → orchestrator verification; full suites green; lint clean; single
    Alembic head; deployed; S4 trip's six missing copies made.

### M21 — Any episode, rewatch, demo removal, pack hygiene (owner 2026-11-03)
Arc is used only by the owner (the demo ended). Owner: "we should make it so
that every episode on every show is playable when clicked on, the episode goes
into download and the video starts playing. also we will introduce a rewatch
path, that will follow the same logic of normal shows, but not changing the mal
entry." Plus the two M17 items (pack match review, `downloads/batch` leftover
sweep) and the demo removal. Plan: `notes/design/m21-plan.md` (gitignored).

The owner's decisions (2026-11-03, final):
1. Any episode on click: every episode of every show, list status irrelevant;
   one click = one demand + player (live for singles; "Downloading n %, plays
   when the file is complete" for packs). — spec FR-A14
2. Demand lifetime: until finished in the current pass or untouched for D days
   (FR-T2); never shelved/cancelled for list status or progress. — FR-A14
3. Walking: after a clicked episode plays, the normal N look-ahead applies from
   that position (halfway prefetch, slow-swarm N, device-held skip), without
   touching the list. — FR-A1
4. Cap `demand_max_open` (default 3, admin setting); demands stay outside K.
   — FR-A14, FR-A10, FR-D2
5. Normal-mode list effects stay (FR-S4: finishing adds as Watching, advances
   MAL). — FR-S4
6. Rewatch = per-show switch, server-stored; ends on off or last episode of the
   pass; no MAL write, no list change, separate pass completion drives marks,
   continue watching, ready to watch, hero pick; same look-ahead from the pass
   position; MAL rewatch fields untouched. — FR-W7, FR-W5, FR-W1, FR-M7
7. Retention unchanged; a rewatch completion stamps a fresh anchor. — FR-T1
8. Docs rewritten (CLAUDE.md acquisition non-negotiable, FR-A1/A10/A14, §8,
   FR-S4/W5, FR-M7 clause; architecture; roadmap M21). — T0
9. Demo account and demo-only code removed. — FR-D5 retired

The five remaining decisions, all accepted on the recommendation 2026-11-03
("go"):
1. Fold "Try episode 1" (FR-A8) into the click — yes (remove the button now,
   delete the code later). — FR-A8 retired
2. Withdrawing a demand (✕ on "Fetching on request", cap refusal lists open
   demands) — yes. — FR-A14
3. Next season pressed during a rewatch — the rewatch carries to the sequel
   when its list entry has progress > 0 or is completed; otherwise normal mode
   (entry created as Watching). — FR-W7 item 5, FR-A9, FR-S5 item 3
4. End of a pass on an airing show — at the newest aired episode. — FR-W7
   item 4
5. "How Arc works" page — remove. — FR-D5, spec §5

Small calls (reported, not asked): `demand_max_open` 0 = no cap; a stale pack
pick auto-dismissed after D days; the batch sweep starts in dry run with a
1-hour mtime floor; `UserOut.is_demo` kept as a constant `false` for one
release.

Order T0 → T1 → … → T10, one Writer at a time; a Validator on every task, a
Reviewer where marked.
- [x] **T0 — Docs first** (S, Validator; verified by the orchestrator 2026-11-03: Validator traced all 14 decisions into FRs, architecture and roadmap, two medium wording defects fixed in the loop; CLAUDE.md, FR-A14 and FR-W7 read personally). Plan section 8 minus the
      `mal/sync.py` docstring: CLAUDE.md acquisition and MAL-write rules;
      spec FR-A1, FR-A4, FR-A8 (retired), FR-A9, FR-A10, FR-A11, FR-A14,
      FR-S4, FR-S5 item 3, FR-W1, FR-W4, FR-W5, FR-W6, new FR-W7, FR-M7,
      FR-T1, FR-D2, FR-D4, FR-D5 (retired), §3, §5, §8, decision log;
      architecture §4, §5.1, §5.1a, §5.2, §5.4, §5.4a, §5.5, §5.7, §5b,
      decision log; this milestone; README demo mentions.
      DoD: every owner decision traceable to a numbered FR or section; no
      "only window-covered" wording left (`grep -i
      "coverable\|not_in_window\|window covers"` in the docs returns only
      decision-log history); demo mentions only in dated history or
      retirement lines.
- [x] **T1 — Model + migrations** (S–M; verified by the orchestrator 2026-11-03: Validator ran the six-revision chain up/down against Postgres with no autogenerate drift, the backfill, both partial unique index refusals, the validator bounds and the idempotent seeds; my own run on merged main 15559a8: model + migration tests 82 passed, full server suite 5351 passed, client 1500 passed, lint clean; one docstring nit fixed). R1 `watch_progress.finished_at`
      (backfill from `completed_at`), R2 `rewatches` (partial unique open
      pass), R3 `walks`, R4 seed `demand_max_open` = 3 (+ `DEFAULT_SETTINGS`,
      `_bounded_int` 0..20, `rules.demand_max_open()`), R6 `pack_picks` +
      `QBIT_AWAITING_PICK`, R7 seed `batch_sweep_dry_run` = true; models and
      settings plumbing. Tests: up/down, backfill, partial unique index,
      validator bounds. DoD: one Alembic head, lint.
- [x] **T2 — Progress core + rewatch service** (L, **Reviewer: MAL
      writes**; verified by the orchestrator 2026-11-03: Validator PASS with eight probes of its own, Reviewer found two must-fix defects — a replayed pass end closing the pass in the past, an old pass finish ending a new trip — fixed with the bounded tail and fail-closed clamped replays and re-confirmed by probe; my own runs: branch full suite 5389 passed, merged main bc728cb targeted 142, client 1500, lint clean; the progress and rewatch diffs read personally). `playback/progress.py`, new `playback/rewatch.py`,
      `playback/sync.py`, `api/playback.py`, `api/playback_schemas.py`,
      rewatch routes, the `mal/sync.py` docstring (FR-S4, FR-S8, FR-W3,
      FR-W5, FR-W7, FR-M4, FR-M7, FR-A9). Tests: zero `mal_writes` and
      unchanged `list_entries` through a full rewatch including the last
      episode with list 5/12, no auto-complete, no entry creation; manual
      mark/unmark move only `finished_at`; an offline replay inside an ended
      pass is MAL-free, one before the pass advances; the pass ends on the
      last (finished) / newest aired (airing) with `rewatch_ended`;
      `finished_at` re-stamped in normal mode without a second MAL write; a
      truncated live duration does not stamp; walks upsert and ignore stale
      replays; concurrent completions → one `newly_completed`.
- [x] **T3 — Wants + demand rewrite** (L, **Reviewer: acquisition**; verified by the orchestrator 2026-11-03: five Writer rounds — the Validator and Reviewer both caught the walk ending on its own completion, then rewatch-off fetching, withdrawn and stale demands on held shows, an occupancy change that crossed the 2026-10-20 in-flight rule (reverted), and a withdraw that admitted its own show past K (reordered); all re-confirmed by probe; my own runs: branch full suite 5440 passed, merged main 0f121f6 targeted 193, client 1500, lint clean; the admission path, planner and walk helper read personally).
      `wants.py`, `demand.py`, `api/demand.py`, `rules.py` (FR-A1, FR-A10,
      FR-A14). Tests: a click on ep 3 of a completed show is never shelved or
      cancelled while downloading (N = 0, K full); a finished demand is
      deleted, not shelved; a stale demand dropped and its download
      cancelled; the cap (a 4th refused with `open[]`; a race → one wins);
      walks (ep 4 unlisted → ep 5 at halfway with N = 1; dropped after the
      walk stops it; a lapse shelves); the rewatch window from the pass
      position with the list window suspended; `following` deletes finished
      walk rows; a listed show plus a backwards walk wants both windows;
      device skip on walks; withdraw ends a demand; the coverage helpers
      gone.
- [x] **T4 — Read API** (M, **Reviewer: playback/acquisition surface**; verified by the orchestrator 2026-11-03: Validator PASS (21 probes) and Reviewer merge-after-fixes — both caught the sequel's `fetchable` judged against the prequel's rows, the Reviewer the show page and the demand disagreeing on "aired" for an announced-only show and the two shelves overlapping during a pass; one fix round (one aired rule in `catalog/airing.py`, Continue watching reads the pass), all pinned by tests; my own runs: branch full suite 5494 passed, merged main 492331f targeted 329, client 1500, lint clean; the gate, `/play`, Ready to watch and the fix diff read personally).
      `api/playback.py` (`/play`, next, next_season),
      `playback/next_season.py`, `api/anime.py`, `anime_schemas.py`,
      `api/home.py`, `catalog/progress.py`, `api/episode_extras.py`. Tests:
      waiting for any aired episode, 404 un-aired; the pack note;
      `fetchable` + `demand.refusal`; rewatch marks, `watched_source` and
      hero order; Ready to watch branches; `/api/progress/completed` pass
      completions.
- [x] **T5 — Retention anchor** (S, **Reviewer: retention**; verified by the orchestrator 2026-11-04: Validator PASS (six probes), Reviewer merge-after-fixes — the anchor switched to `greatest(completed_at, finished_at)` to match `GET /api/progress/completed`, two-user, in-pass un-mark, late-replay, microsecond-edge and manual-mark tests added; the hold (b) "not finished since" rule is the orchestrator's call, reported to the owner; my own runs: branch full suite 5512 passed, merged main ecb6dd0 targeted 116, client 1500, lint clean; the sweep diff read personally).
      `retention/sweep.py` (FR-T1). Tests: a rewatch completion at T →
      deletable at T + 6 h; demand lifecycle; a walk want keeps the playing
      episode; floor eviction order. Can follow T2 directly.
- [x] **T6 — Client** (L, Validator; Reviewer optional; verified by the orchestrator 2026-11-04: Validator FAIL→PASS — it caught that an open demand on a ready episode had no ✕ anywhere; one fix round added the withdraw on every demanded row and in the cap list, and (orchestrator's call) the player keeps polling under the cap when the episode is already being fetched; re-confirmed by probe; my own runs: client 1513 passed on the branch and on merged main 5d5de12, lint clean; browser check against the dev stack from the worktree: Play chips and the hint, the paused refusal in place, one POST per open, "Fetching on request" with its ✕, the cap toast with links and ✕ (withdraw works), rewatch on/off with the badge, an in-pass completion that stamped only `finished_at` and left the list, MAL log and pass untouched with no toast, the announced-only 409 sentence, the admin Rules fields, Home unchanged; the Home "Rewatch" label stays unbuilt (needs a server field; optional in the plan); pack note and `unavailable` sentence covered by Vitest only). Plan section 7 +
      Vitest (EpisodeRow clickability and toast, RewatchControl, Player
      demand on `demanded: false`, pack note, cap refusal, rewatch-ended
      toast, withdraw, `downloads.watched` for a pass completion). DoD:
      lint, suite, Chrome check, the owner's iPad check on a pack and on a
      single.
- [x] **T7 — Pack match review** (M–L, **Reviewer: acquisition +
      matching**; moved from M17; verified by the orchestrator 2026-11-04: Validator PASS (ten probes), Reviewer merge-after-fixes — both caught a pick starting a download under a pause or disk hold; the Reviewer also a lock-order inversion between the reconcile job and the pick route, an irreversible dismissal from one empty client listing, parser readings on the picked pack still claimable afterwards, a pack orphaned in the client on a mid-loop error, and dead picks lingering D days; one fix round closed all of them with tests and the Reviewer re-confirmed every item (verdict merge); my own runs: branch full suite 5559, merged main 74cdc7e targeted 491, client 1526, lint clean; the pick, dismiss and reconcile paths read personally; held-pack liveness check built as the reconciliation (gone from the client after 1 h, empty listing ignored); follow-ups to T10: read the client listing before taking the wants lock, a two-pass gone rule, `PICKABLE_STATES` import in the schema). A pack refused permanently for
      identification is kept stopped with nothing selected
      (`awaiting_pick`, `pack_picks`), the episode `unavailable` "the pack's
      files need a person's pick (Review)"; `POST /api/review/packs/{id}/pick`
      claims, re-selects and starts it; `…/dismiss` tombstones it; `GET
      /api/review/packs` + summary count; a "Season packs" section on
      Review, linked from the Show row and the waiting player; no auto-link,
      no LLM apply; a stale pick auto-dismissed after D days (FR-A4, FR-A11,
      FR-D4). Tests: pure eligibility; a pg refusal → pending pick; pick →
      claim/reselect/downloading; dismiss → tombstone; pick on a withdrawn
      want → 409; second pick → 409; landing → linked confirmed; Vitest.
      Depends on T3; runs after T6.
- [x] **T8 — `downloads/batch` leftover sweep** (M, **Reviewer: retention +
      file deletion**; moved from M17; verified by the orchestrator 2026-11-04: Validator FAIL→PASS and Reviewer merge-after-fixes→merge over two fix rounds — both caught "gone from the client" failing open on an empty or category-filtered listing; the Reviewer also the missing recheck after deleting from a pack the client still holds (the 2026-10-29 incident's shape), a session left failed by the step, no client re-ask before unlinking, and the dry-run state ignoring `RETENTION_DRY_RUN`; orchestrator's call: a pack is swept only when finished (every wanted file complete and the client fetching nothing in it) or confirmed gone (non-empty listing, category-independent lookup, row state agreeing); all re-confirmed by probe; my own runs: branch full suite 5609, merged main be7ae43 targeted 168, client 1530, lint clean; the pure rule and the delete step read personally; ships with `batch_sweep_dry_run = true` — stays on until the owner has read a production dry-run log). `retention/batch_sweep.py`
      `leftover_files(session, settings, qbit)` (FR-T1, spec rule list),
      a step of the hourly retention job, `batch_sweep_dry_run` (default on),
      `leftover_files`/`leftover_bytes` in `GET /api/retention/preview` and
      the admin Retention tab. Tests: sparse files
      (claimed/unclaimed/in-flight/recent), qBittorrent priority mock,
      symlink refused, dry run deletes nothing, a downloading pack untouched.
      Depends on T3 and the M20.4 B guards.
- [x] **T9 — Demo removal** (M, **Reviewer: auth + media-serving guards**; verified by the orchestrator 2026-11-04: Validator PASS (nine probes incl. a by-hand migration round-trip with a row and `alembic check`), Reviewer merge-after-fixes (tests only: anonymous and deactivated callers now pinned to 401 on all twelve former demo routes; the kept `is_demo: false` wire shape pinned on the client); every removed guard was only the demo branch, session and ownership checks intact, confirmed by probe; production pre-check: the users table holds only the owner's admin account with the flag off; my own runs: branch full suite 5633, merged main 20927a4 targeted 192, client 1514, lint clean, one Alembic head 91b56c5bdf4a; the migration and the media-route diff read personally).
      Plan section 6 + R5 (drop `users.is_demo`; `UserOut.is_demo` a
      constant `false` for one release); server guards, CLI `--demo`,
      client nav/strip/page/fixtures, `README.md`/`deploy/README.md` (FR-D5
      retired). DoD: `rg -i "is_demo|isDemo|demo_account|HowArcWorks|how-arc-works"
      server/arc client/src` returns only the deprecated `UserOut` constant.
      Last, to avoid conflicts in `anime.py`, `playback.py`, `home.py`,
      `Show.tsx`, `Player.tsx`.
- [x] **T10 — Integration + DoD** (M, orchestrator + Validator; integration half verified by the orchestrator 2026-11-04 and merged as 35f1b5a: `tests/slow/test_m21_flow.py` runs all three scenarios for real (the cap race fails when the want lock is removed, confirmed by both verifiers); follow-ups landed: the client listing read before the wants lock in the pick reconcile, a two-pass "gone" rule on `pack_picks.absent_since` (revision 1e9bbaa45bb6, the single head), `PICKABLE_STATES` in the models, the Home "Rewatch" label; Validator PASS, Reviewer merge after two test fixes; my runs: branch full suite 5640, merged main slow flow 3/3, targeted 182, client 1516, lint clean. Deployed 2026-11-04 by the orchestrator on the owner's authorization: acquisition paused first, `make backup && git pull --ff-only && make up`, Alembic current 1e9bbaa45bb6 (nine revisions from a7c2e4f9d1b3), settings acquisition_paused=true / batch_sweep_dry_run=true / demand_max_open=3, api/worker/caddy recreated healthy, public /api/health 200, no errors in the logs. Remaining for the owner: resume acquisition, read one dry-run log before switching the leftover sweep on, and the iPad check on a pack and a single).
      `tests/slow/test_m21_flow.py`: click ep 3 of a completed show → demand
      → live play → finish → want deleted → zero MAL writes → deletion after
      6 h; rewatch on → ep-1 window → pass through the last episode →
      auto-end → zero MAL writes; the cap race. Suites green, lint, one
      Alembic head, docs reconciled, deployed with acquisition paused and
      resumed on the owner's word.
- **DoD:** T0–T10 ticked after the orchestrator's own verification; full
  suites green; `make lint` clean; a single Alembic head; spec, architecture
  and CLAUDE.md match the code; deployed on production (backup first,
  `alembic current` checked); the owner's iPad check on a pack and a single.

### M22 — Redesign, account email, job control, keep one episode (owner 2026-12-25)
Owner, 2026-12-25: "a redisgn of everything … make an artifact with the same
style of design and theme but better, once approved it goes in"; "the
subtitles need to always be above the playbar when its shwoing, so they
should not be behind it"; "password reset with email, we might need to
insatll an smtp server"; "i wanna be able to have full control on everything,
start a waiting job, stop a job that is stuck, and so on"; "an option to
download single episode without initiating a trip, just have a download
button"; "dont forget to add animations to the designed site, it ca't be
boring"; on the mock: "looks good, i trust you to make it awesome". Plan:
`notes/design/m22-plan.md` (gitignored). Absorbs M15's open design and
layout items and M17's email item (dated notes there).

The owner's decisions (2026-12-25):
1. Redesign every page, approved from a mock: ground #0A0F0D, surface
   #111916, accent #2FD6C3, amber #F5C451, Sora headings and Inter body
   (self-hosted, served same-origin, no third-party requests), a floating
   glass top bar with a pill segmented nav, a phone bottom pill tab bar, a
   banner hero for the next episode, rails, chips, pill buttons. — spec §5
2. Motion is required ("it can't be boring"), honouring reduced motion. —
   spec §5 "Motion"
3. Subtitles always above the playbar whenever the controls show, WebVTT and
   burned-in alike. — spec FR-S11
4. Password reset **with email**: self-service "Forgot password?" and an
   admin-made link; invites by email. — spec FR-E1–FR-E3
5. Full job control: start a waiting job, stop a stuck one, and so on. —
   spec FR-D6
6. Download one episode without a trip: a download button on any aired
   episode. — spec FR-A17
7. A native iPad/iPhone app is decided as M23 (below), replacing the
   installed web app on those devices; the web app stays for the Mac and
   admin; Audiosey is not part of it. — spec FR-U1, §8, §9

The plan's recommendations, adopted as the orchestrator's calls on the
owner's delegation ("i trust you to make it awesome"), each revertible:
the Home hero is the next episode
and the recommendations a "Picked for you" rail (FR-W1); the nav labels
Home · Schedule · My list, the phone tabs Home · Schedule · My list · Offline
and the account sheet with Log out, "Watch Now" renamed Home (§5); additive
`arriving`/`demand`/`keep` on `GET /api/home` (architecture §5b); FR-W1
amended so the Airing this week chips show availability only; an
auto-advance countdown at media `ended` (FR-S5); a "Skip 1:25" pill; a speed
menu; the audio language as a non-interactive chip (§5); burned-in subtitles
handled by fitting the picture above the bar (FR-S11); email through stdlib
`smtplib` in `asyncio.to_thread`, no new dependency, SMTP from env only,
relay or own server left open (FR-E1, spec §9); change password while
signed in with a notice email (FR-E4); links valid 60 min self-service and
24 h by default for an admin's, 1..72 (FR-E2, FR-E3); the job-control schema
with `log_tail` and `job_type_pauses`, and `POST /api/jobs` narrowed to an
allow-list (FR-D6); the keep's own cap `keep_max_open` (default 5 — offered
to the owner, who did not object), refused while paused or held, stale after
D days untouched, ended by a device report, a finish or a withdraw, shelved
`kept_on_device`, prepared for streaming as normal and never through the
trip-only path (FR-A17, FR-D2); token sign-in deferred to M23.

Decided by the owner later the same day (2026-12-25, "use as many fonts as
you want. regarding motion-use library"): the fonts come in as
`@fontsource-variable` packages and motion is built with the Motion library
(spec §5, §9). Still open: the mail
provider, relay on 587 recommended (needed before T16 sends a real email;
spec §9).

Small calls (reported, not asked): a stopped job ends `cancelled` with
"Stopped by an admin (<email>) at …"; stop requests polled every 2 s;
Release after 60 s unanswered or a stale heartbeat; Run now = due now,
priority ≤ 1, never past a pause; forgot-password limits 5 per IP and 3 per
address an hour; plain-text email bodies.

One Writer at a time, a Validator on every task, a Reviewer where marked.
T3 and T4–T6 deliver value apart from the restyle and may land earlier;
migrations are three linear revisions, T4 → T5 → T6.
- [x] **T0 — Docs first** (S, Validator; verified by the orchestrator 2026-12-25: docs-only diff of four files read, the seven new FR ids defined once each, CLAUDE.md clause (e) checked against FR-A17, merged at the m22-t0-docs merge). Spec §5 page table, navigation
      and Motion, FR-W1, FR-S5, FR-S9, FR-S10, new FR-S11, new §4.11
      FR-E1–FR-E4, §2, §3, new FR-D6, FR-D1–FR-D3, new FR-A17, FR-A10,
      FR-T2, FR-U1, §7, §8, §9, decision log; architecture §1, §2 job
      control, §3 (new M22 shell section), §4, §5.1a, §5.4a, §5.4d, §5b, §7,
      §8, §9, decision log; this milestone and M23; CLAUDE.md acquisition
      clause (e) and the K sentence. DoD: every decision traces to a spec
      line; `grep -n "Watch Now" spec.md` only in history; no FR id collides.
- [x] **T1a — Tokens, fonts, motion layer** (M, Validator). Verified by the orchestrator 2026-12-25: Validator failed round 1 on the test harness (a synchronous frame shim stranded Motion's jobs), fixed with an awaited `flushMotion()` contract; fonts self-hosted (two Latin woff2, no third-party request, seen in a browser); contrast table all above 4.5:1; my own run: client 1547 passed in 72 files, `make lint` clean; Motion costs +32 KB gzip, loaded up front (orchestrator's call).
- [x] **T1b — Primitives in the new look** (M–L, Validator). Verified by the orchestrator 2026-12-25: Validator failed round 1 (a shared hover class forced `position: relative`, so the rail arrows left their edges), fixed at the root (no class builder sets position) with the pill reworked to slide on `x` only in 240 ms; my own run: client 1618 passed in 73 files twice, `make lint` clean; seen in Chrome on a throwaway page (arrows absolute at the rail edge, pill slides, card lift, chip tones).
- [x] **T2 — Shell and navigation** (M, Validator). Verified by the orchestrator 2026-12-25: validation found Back out of the player replaying the page cross-fade (fixed: no transition ever runs into or out of `/watch/…`, history steps included), 40 px nav targets (now 44) and a cramped search at 820 px (a search button below 1024 px); my own run: client 1659 passed in 73 files, `make lint` clean; seen in Chrome against mocked data at 1440, 820 and 390 px (glass bar, sliding nav pill, account popover and phone sheet). The logo stays the existing asset and the content width stays 1180 px until the owner says otherwise.
- [x] **T3 — Subtitles above the controls** (M, Validator; the owner's iPad
      check) (FR-S11).
      Verified by the orchestrator 2026-12-25 on the dev library in Chrome (database, API and client only; no worker): a burned-in 1080p episode — with the controls showing, the picture is fitted above the bar and the subtitle line sits above the scrubber; with the controls hidden the picture fills the window again. The text-track case (cues lifted above the bar) was seen only by the Writers on an ffmpeg test stream: the dev library has no episode with a text track. Still owed: the owner's iPad check.
- [x] **T4 — Job control, server** (L; **Reviewer: acquisition +
      retention**; Validator) (FR-D6). Verified by the orchestrator 2026-12-25: Validator PASS (18 acceptance points, 23 probes), Reviewer no blockers and 8 should-fixes all applied in one fix round (per-run identity, `poll_qbit` and `mal_import` never interrupted, stops never swallowed or undone, released rows cleaned up, log tail kept only when worth reading); my own run on the merged branch: server 5696 passed, 7 skipped; `make lint` clean; scope checked (no client, wants, retention or MAL files). Alembic head `0996697f79a9`.
- [x] **T5 — Email, password reset, change password, invite by email, Verified by the orchestrator 2026-12-25: Validator conditional PASS (its own probes did not run), Reviewer twice with no blockers; two fix rounds (tokens out of Caddy's access and error logs and out of Referers, forgot cannot kill an admin's link or send twice in 10 minutes, no job when email is off, the asked-about address scrubbed from the job, a retry mints a full-lifetime link, case-insensitive redaction); my own run with main merged: server 5810 passed, 7 skipped; client 1710 passed; `make lint` clean. Alembic head `48d8ce63ddee`. Email stays off until SMTP is configured by env at deploy (mail relay still the owner's choice).
      server** (L; **Reviewer: auth**; Validator) (FR-E1–FR-E4).
- [x] **T6 — Keep one episode for a device, server** (M–L; **Reviewer:
      acquisition + retention**; Validator) (FR-A17).
      Verified by the orchestrator 2026-12-25: two Reviewer passes (the first found that the installed app re-sends the offline request by itself, so a keep got its own `/keep` routes and the offline routes went back byte-for-byte; the second found no blocker); my own run on main with T7s merged: server 5891 passed, `make lint` clean. Migration `658851e3b349`. Not proven: the chain download → copy → device report → shelve end to end with a real device.
- [x] **T7 — Home** (L, Validator; **T7s**, the additive `GET /api/home`
      fields, S with **Reviewer: acquisition surface**) (FR-W1).
      2026-12-25: T7s (server fields) and the page are merged; server suite 5891 and client 1819 passed on the orchestrator's runs. Not ticked until the orchestrator has looked at the page in a browser.
      Seen by the orchestrator 2026-12-25 as the T15 screenshots (mocked data, 1440 and 390 px) in `notes/design/after-m22/`; real data is part of the T16 browser pass.
- [x] **T8 — Show page** (L, Validator).
      2026-12-25: merged; client 1819 passed on the orchestrator's run. Not ticked until the orchestrator has looked at the page in a browser.
      Seen by the orchestrator 2026-12-25 as the T15 screenshots (mocked data, 1440 and 390 px) in `notes/design/after-m22/`; real data is part of the T16 browser pass.
- [x] **T9 — Player chrome** (L, Validator; the owner's iPad check) (FR-S5,
      §5 Player).
      Verified by the orchestrator 2026-12-25 on a real episode in Chrome: top bar with the rendition chip and Download, the centre transport, the scrubber, Watched, the audio chip, Speed and Fullscreen; the controls fade out during playback. Not seen by the orchestrator: the end card's countdown on real data, Safari, element fullscreen, a live stream. Still owed: the owner's iPad check.
- [x] **T10 — Keep one episode, client** (M, Validator; Reviewer optional)
      (FR-A17, FR-S9). Depends on T6, T8, T9.
      Verified by the orchestrator 2026-12-25: read the diff — `POST …/keep` is sent from one place (`DownloadManager.keep`), reached only from the button's click handler; waiting uses `GET …/keep` every 20 s; the legacy poll and reask never touch a `fetching` record. A test runs every phase, a 500, offline, a reopen and the legacy paths and asserts 5 POSTs for 5 presses. My own run: client 1850 passed in 82 files, `make lint` clean. Seen in Chrome by the Writer on mocked data. Not proven: a real server, a real iPad.
- [x] **T11 — Login, Invite, Forgot, Reset and Change password pages** (M; Verified by the orchestrator 2026-12-25: client only; my own run with main merged: 1748 passed in 80 files, `make lint` clean; seen in Chrome on mocked responses: Login with the Forgot password link, and the reset page, where the link's token is gone from the address bar and the page once read (checked with the real browser router). Not seen: the forgot and Account pages, password-manager behaviour, a real email round trip (needs SMTP).
      **Reviewer: auth**; Validator) (FR-E2–FR-E4). Depends on T2, T5.
- [x] **T12a — Admin Jobs tab controls** (M, Validator) (FR-D6). Depends on Verified by the orchestrator 2026-12-25: client only; my own run on the branch with main merged: 1688 passed in 74 files, `make lint` clean; seen in Chrome at 1440 px on fixture data (paused chip, status chips, per-status actions, the Stop confirm for a never-interrupted type with the server's reason, Release disabled until it opens). Not seen at 390 px. Follow-ups: the paused chip moves to the Admin header in T12b; the server should send `releasable`/`release_opens_at`, a release warning for every type and the stopping admin's email so the client stops working them out.
      T4.
- [x] **T12b — Admin restyle and Users tab** (M, Validator) (FR-E1, FR-E3). Verified by the orchestrator 2026-12-25: my own run with main merged: client 1788 passed in 81 files, the job-control and job tests 109 passed, `make lint` clean; the full server suite on the branch was the Writer's (5814 passed) and runs again on main before the next push. The server now sends `releasable`, `release_opens_at`, the stopping admin's email and a release warning for every type, so the Jobs tab no longer works them out; the paused chip sits in the Admin header. Seen in Chrome by the Writer on mocked data (Users with the reset dialog, Storage; Users, Invites and the email panel at 390 px). Not seen: Rules, Acquisition, a real server.
      Depends on T5.
- [x] **T13 — Schedule, My List, Search, Recommendations** (M, Validator). Verified by the orchestrator 2026-12-25: look only, no behaviour, route or label change; my own run: client 1718 passed in 77 files, `make lint` clean; seen in Chrome by the Writer on mocked data (all four at 1440 px; Schedule, My list and Search at 390 px). Not yet seen by the orchestrator on real data: part of the T16 browser pass.
- [x] **T14 — Downloads, MAL, Review, NotFound, RouteError, ErrorState** (M, Verified by the orchestrator 2026-12-25: look only; no file under `client/src/lib` changed, so no request to MyAnimeList or from Review changed; my own run with main merged: client 1749 passed in 80 files, `make lint` clean; seen in Chrome by the Writer on mocked data (Downloads, MyAnimeList, Review, NotFound at desktop; the first three at 390 px). Not yet seen by the orchestrator on real data: part of the T16 browser pass.
      Validator).
- [x] **T15 — Consistency pass** (M, Validator): transitional aliases gone,
      contrast, focus, reduced motion, 44 px targets, skeletons; before and
      after screenshots of every page at four widths.
      Verified by the orchestrator 2026-12-25: my own run: client 1856 passed in 82 files, `make lint` and the build clean; no server file changed. One width token (`max-w-page`, 1280 px), old aliases gone (the `--arc-accent` token itself stays: it is the M22 name), no builder sets `position`, "Watch Now" is "Home", the season hero no longer rotates by itself. Screenshots of every page at 1440 and 390 px (mocked data) looked at for Home and Show. Not looked at: Player chrome with media, a reduced-motion emulation pass, real hover.
- [x] **T16 — Integration and deploy** (M, orchestrator + Validator):
      `tests/slow/test_m22_flow.py`, suites green, one Alembic head, docs
      reconciled; deployed with acquisition paused, resumed on the owner's
      word; a test email sent from Admin.
      2026-12-25: `tests/slow/test_m22_flow.py` merged (3 flows; qBittorrent and the indexer faked at the HTTP boundary as in the M20/M21 flows, ffmpeg real); the orchestrator's browser pass on the dev library done (Home, Show, Player, Admin Users and Jobs, Schedule, Downloads at 1440 px; three migrations applied cleanly to the dev database). Deploy waits for the owner's word.
      2026-12-25 ~14:55 UTC: deployed on the owner's word (backup first; prod on 5ea3e2b; `alembic current` = 658851e3b349; containers healthy; `/api/health` ok with 0 config warnings; no error lines in api, worker or caddy two hours on; `no-referrer` served on `/reset-password/*`; the other sites behind the shared proxy answered 200). Acquisition was left running, not paused, as the owner was told before the deploy. Email goes through a relay on port 587 (the host blocks outbound 25 and 465, tested); the test email from Admin was sent, delivered and opened. Orchestrator's signed-in look at production in Chrome at 1440 px: Home, a show page (Download on not-fetched rows), Schedule, Downloads, Admin Users and Jobs. Not shown: the Player on production, a real reset email end to end, a real kept episode through the torrent client, and the owner's iPad checks (DoD items below stay open).
- Deferred to M23 (owner 2026-12-25, recommendation adopted): token
  sign-in for native clients (T-opt in the plan).
- **DoD:** T0–T16 (with T1a/T1b, T7s, T12a/T12b) ticked after the
  orchestrator's own verification; full suites green; `make lint` clean; a
  single Alembic head; spec, architecture and CLAUDE.md match the code;
  deployed on production (backup first, `alembic current` checked); the
  owner's iPad check of the player's subtitle rule (a remux episode and a
  burned-in one, windowed and in fullscreen), of the redesign, and of a
  single-episode download; a real reset email received.

### M23 — Native iPad/iPhone app (decided 2026-12-25, planned 2026-12-26)
Owner, 2026-12-25: iPad and iPhone only; the native app **replaces** the
installed web app on those devices; the web app stays for the Mac and for
admin; Audiosey is not part of it; M22 ships first. Carried in from M22:
token (bearer) sign-in for native clients. Owner's M23 answers, 2026-12-26:
technology "Swift + SwiftUI"; delivery "TestFlight, private"; extras beyond
parity with the installed web app (Home, Show, Player, Downloads, Schedule,
My list, search, trips, rewatch; background downloads included) "AirPlay to
a TV, New-episode notifications, Home Screen widget"; push "New + asked-for";
"Start phase A"; AirPlay receiver "Apple TV"; devices "Both on iOS 27".
Plan: `notes/design/m23-plan.md` (gitignored). Spec §4.12 (FR-N1–FR-N7).

The decisions (the plan's §1; owner's answers or, where marked, the plan's
recommendation taken by the orchestrator and reported for objection):
1. Minimum iOS **26.0** (both devices run 27; 26 keeps CI images usable). —
   spec §4.12, §9
2. Swift 6, SwiftUI, AVFoundation/AVKit, URLSession, WidgetKit,
   UserNotifications, CryptoKit, Keychain; **no third-party packages**
   except Apple's `swift-openapi-generator`/`-runtime`; persistence as
   Codable JSON documents. — spec §9; architecture §3 "iOS client (M23)"
3. API types **generated** (types only) from `ios/openapi.json`, which a
   server script exports and a server test keeps current. — spec §9
4. **Device sessions**: per-device, 180 days sliding
   (`DEVICE_SESSION_TTL_DAYS`), Keychain, revocable from the web Account
   page, the app, and an admin's Users tab. — spec FR-N1, §7
5. **AirPlay media grant: OPEN.** Asked only if spike S3 shows the Apple TV
   does not carry the session; it would reinterpret the "media routes
   require a session" non-negotiable. — spec §9 (open), FR-N7
6. Subtitles over AirPlay: the TV draws them; FR-S11 holds on Arc's own
   screens, the TV is the documented exception (orchestrator, as
   recommended). — spec FR-N3
7. Background mode `audio` only for AirPlay; local playback pauses in the
   background; no Now Playing info or remote commands (orchestrator, as
   recommended). — spec FR-N3, FR-N7, §8
8. Push: (a) a new episode of a show the user is watching, (b) an episode
   they demanded or kept; never backlog or re-encode; opt-in per device; no
   sound; grouped per show (owner: "New + asked-for"). — spec FR-N5
9. `httpx[http2]` for APNs, JWT via the existing `cryptography`; the key by
   env only (`APNS_*`) (orchestrator, as recommended). — spec §9
10. Bundle id `dev.atomworks.arc`, widget `.widget`, App Group
    `group.dev.atomworks.arc`; Home Screen "Arc", store record "Arc Anime"
    (orchestrator, as recommended). — spec §4.12
11. TestFlight from the build Mac (`ios/scripts/testflight.sh`) on the
    owner's word, never from GitHub Actions; internal testing only (owner:
    "TestFlight, private"). — spec §4.12, §9
12. An `ios` CI job on GitHub macOS runners, path-filtered to `ios/**`,
    simulator build + ArcKit tests, no signing (orchestrator, as
    recommended). — spec §9; architecture §10
13. Web-only after the cutover: Admin, MyAnimeList connect, Review, the
    Recommendations page, invites, password reset; "Picked for you" stays on
    Home in the app (owner, "Start phase A"). — spec FR-N2
14. The iOS install hint is retired at the M23 DoD; the web app keeps
    working in iOS Safari and stays installable on the Mac; the installed
    web app is opened online once before it is deleted (orchestrator, as
    recommended). — spec FR-U1
15. The widget fetches `GET /api/home` itself with the shared Keychain
    token, falling back to the app's snapshot (orchestrator, as
    recommended). — spec FR-N6

Not chosen (owner 2026-12-26): picture-in-picture, lock-screen controls;
also out: Chromecast, background playback without AirPlay, Lock Screen and
StandBy widgets (spec §8).

Small calls (reported, not asked): an `arc://` URL scheme (no universal
links); downloads in Application Support, excluded from backup; one
download at a time; `BGAppRefreshTask` id `dev.atomworks.arc.refresh`;
notification `thread-id` `anime-{id}` and `apns-collapse-id` `ep-{id}`;
grants, if ever approved, last 8 h.

Phases, in order: **A** first installable build (T0, T1, T2, T3, S1, S3, T4,
T5, T6a, T6b, T7) → **B** downloads (S2, T8, T9, T10, T11) → **C** parity
(T12, T13, T14) → **D** extras (T15 (+T15s), T16, T17, T18) → **E** cutover
(T19). Server and iOS Writers run in parallel only on disjoint files, each in
its own worktree, each server Writer with its own test database;
`xcodebuild` runs are sequenced. Migrations are linear: T1 → T16 (→ T15s).

- [x] **T0 — Docs first** (M; verified by the orchestrator 2026-12-26: docs-only diff of four files, FR-N1–FR-N7 read against the plan and the owner's answers, decision 5 recorded as open, non-negotiables unchanged). Spec §4.12 FR-N1–FR-N7, §1, §7,
      §8, §9, FR-U1, FR-W1/FR-W6/FR-E1 notification lines, decision log;
      architecture §1, §3 "iOS client (M23)", §4, §5.10–§5.12, §5b, §7, §8,
      §9, §10, decision log; this milestone; CLAUDE.md header, iOS
      conventions, commands. Decision 5 recorded as open only.
- [x] **T1 — Device sessions, server** (verified by the orchestrator 2026-12-26: diff read; independent Reviewer found no blocker, its seven findings fixed by a fresh Writer with a failing test first; own run on the merged branch: ruff, format and mypy clean, single Alembic head 90bf3dfe37c8, full server suite 5923 passed. Not shown: two simultaneous sign-ins of one device; anything on a real device (S1–S3). Added on review: control characters refused at sign-in, deactivation ends sessions. The admin's list of a user's devices moves to T14.) (M; **Reviewer: auth**; Validator)
      (FR-N1). `sessions` columns, `POST`/`DELETE /api/auth/token`, the
      sessions list and revoke routes, admin revoke, bearer path in
      `deps.py`, `DEVICE_SESSION_TTL_DAYS`; no change to `csrf.py` or `/media`.
- [x] **T2 — OpenAPI export and drift test** (verified by the orchestrator 2026-12-26: script read; `make ios-openapi` leaves the committed file unchanged; drift and normalisation tests pass; `make ios-test` green with the regenerated schema. The Writer showed the drift test failing on an added field.) (S, sonnet; Validator).
      `server/scripts/export_openapi.py`, `test_openapi_snapshot.py`,
      `ios/openapi.json`, `make ios-openapi`.
- [x] **T3 — Xcode project skeleton and iOS CI** (verified by the orchestrator 2026-12-26: `make ios-test` run on main, 7 ArcKit tests and the unsigned Arc + widget simulator build green; Hello screen seen on the iOS 27.2 simulator; the `ios` CI job green on GitHub at 2463c65. Not shown: iPad, a signed build, the widget on a Home Screen. The generator pulls OpenAPIKit and Yams at build time only; neither is linked into the app.) (M, Validator).
      Folder-synchronized `ios/Arc.xcodeproj`, xcconfigs (Team ID only in the
      gitignored `Local.xcconfig`), `ArcKit` with empty modules and a test
      each, entitlements, Info.plist keys, the `ios` CI job, `make ios-test`.
- [ ] **S1 — Spike: AVPlayer with auth on the owner's iPad** (M; the
      owner's hands). The cookie reaches every HLS request (subtitles and
      EVENT re-fetches included), live start, legible cues, HEVC copy.
      Findings noted here.
      First device run 2026-12-26 (owner's iPad Air 5th gen, iPadOS 27.3.1
      per the app; one remux episode with English subtitles, the only one
      on the server): sign-in 200; cookie on the asset (mode A) and cookie
      in shared storage (mode B) both played, sought and scrubbed with no
      error; production logs for the window show 12 playlists, 344 fMP4
      parts, 3 init files and 367 subtitle parts, all 200, no 401 (B
      failed only on the simulator). Legible cues arrive with line
      position 100. Still open: live start (no downloading episode
      existed), a burned-in episode, the HEVC local copy.
- [ ] **S3 — Spike: AirPlay with auth** (S–M; the owner's hands and his
      Apple TV). What the TV sends (user agent, IP, cookie, status),
      subtitles on the TV, progress while locked. **Gate**: 401s on the TV
      take decision 5 to the owner and add T15s.
- [x] **T4 — ArcKit networking and auth** (M; **Reviewer: auth (client)**;
      Validator). APIClient (bearer, `Origin`, 401 → signed out, typed
      refusals), Keychain store, DeviceIdentity, sign-in and sign-out, SSE
      reader, the AVPlayer cookie factory.
      Verified by the orchestrator 2026-12-26: Reviewer found no blockers,
      4 should-fixes and 6 minors; all but one applied by a fresh Writer,
      failing test first (every redirect refused, sign-out clears locally
      before telling the server, a failed Keychain delete reported, the
      stale-401 race and stream cancellation tests made able to fail). My
      own `make ios-test` on the merge: 40 ArcAPI + 28 ArcAuth tests pass,
      `** TEST SUCCEEDED **`, `** BUILD SUCCEEDED **`. No separate Validator
      was run (the review and fail-first fixes covered it). **Not proven:**
      the real Keychain (the test runner has no Keychain entitlement, so
      storage is shown only with an in-memory stand-in; first real proof is
      a signed build on a device); nothing has run against a real server.
      **Open, the owner's call:** Keychain items this-device-only or
      restorable from a backup (unchanged for now: restorable).
- [x] **T5 — Shell, Sign in, Home, Show** (L, Validator; may split T5a
      shell/Sign in/design system, T5b Home, T5c Show) (FR-N2).
      **T5a done** (orchestrator, 2026-12-26): session model in ArcKit
      (24 tests), Sign in, five-tab shell, account sheet stub, design
      tokens; my own `make ios-test` on the merge passed (48 ArcAuth + 40
      ArcAPI tests, `** TEST SUCCEEDED **`, `** BUILD SUCCEEDED **`);
      screens looked at from simulator screenshots taken with a fake
      signed-in state (iPhone, iPad portrait, larger text). **Not shown:**
      iPad landscape, a real sign-in against a server, the Keychain on a
      device, autofill, VoiceOver. System font in place of Sora/Inter
      (owner to decide).
      **T5b done** (orchestrator, 2026-12-26): Home, read-only — hero,
      Continue, Ready, Airing this week, Arriving now, Picked for you,
      failures — with the web Home rules ported (88 tests) and an artwork
      loader that sends the bearer to Arc's origin only (6 tests); my own
      `make ios-test` on the merge passed; screens looked at from fixture
      screenshots (iPhone, iPad portrait, larger text). Home sends only
      GETs (tested). **Not shown:** a real server, real artwork and its
      disk cache, pull-to-refresh and live updates by hand, VoiceOver.
      The Player destination is a placeholder until T6a.
      **T5c done** (orchestrator, 2026-12-26): Show — header, status and
      score controls, episode rows with state chips, Play (route only), a
      disabled Download placeholder. Reviewer (list and MAL writes): no
      blockers; every write traces to an explicit pick of a different
      value, body = the picked field only, same as the web; fixes applied
      (stale-read race tests, a source tripwire for where views may
      write, DEBUG preview arguments inert outside fixture mode); second
      review pass on the fixes: no blockers. My own `make ios-test` on the
      merge passed (86 Show tests among the suites). Screens looked at
      from fixture screenshots. **Not shown:** a real server or MAL sync,
      the rollback banner in the running app, VoiceOver. **Left for later
      tasks:** "Fetch this show" on a dormant entry, mark watched, keep
      offline, trips, rewatch toggle. **Backlog from the second review:**
      re-read the page after a failed write; a write can outlive its
      screen (per-show in-flight guard). **Open, the owner's call:** a
      confirmation on "Not on list"; the dormant note's wording.
- [x] **T6a — Player core: playback, progress, demand** (L; **Reviewer: MAL
      writes + acquisition**; Validator) (FR-N3, FR-S3/S4, FR-A14). Ported
      ProgressReporter, the live `expected_duration` rule, a demand only on
      an explicit press, outbox handoff, rewatch messages.
      Verified by the orchestrator 2026-12-26: Reviewer (MAL writes +
      acquisition) found no confirmed blocker and two real risks — a
      still-downloading stream's first report could carry the live edge
      (an unearned completion), and close right after Retry could report
      position 0 — plus the demand rule built stricter than FR-N3 item 5.
      All fixed test-first by a fresh Writer: playback and reporting start
      only after the opening seek lands; state is per loaded item;
      background time around the last report; DEBUG dev launches are
      read-only; a Play press demands once on the opening answer, any
      other opening shows Fetch. The test engine was made as asynchronous
      as AVPlayer, which exposed 13 failing tests and two more bugs.
      Second review of the fixes: no blockers, no should-fixes. My own
      `make ios-test` on the merge passed (146 playback tests among the
      suites). Real look before the fixes: one already-completed episode
      played 40 s on iPhone and iPad simulators against the local server;
      only progress reports written; no MAL log row, want, demand or job.
      **Not proven:** the real AVPlayer engine's opening-seek handling and
      the background-time request after the fixes (no real run yet); a
      live stream, text subtitles, the waiting and refusal views against a
      server, mark watched against a server, a device. **Carried into
      T6b:** a late demand answer must not replace a playing player;
      cancel the seek timer on the final flush; the PlayerSource comment;
      a closed player after a stray disappear. **For T8/T9:** skip the
      automatic demand when the device holds a copy.
- [x] **T6b — Player chrome, subtitles above the controls, countdown** (L,
      Validator; the owner's device check) (FR-N3, FR-S11, FR-S5).
      CueLayout, PictureFit, CC, countdown only to ready, Skip 1:25, the
      1:30 card, speed.
      Verified by the orchestrator 2026-12-26: built by a Writer, then
      four fix rounds. My look at the first screenshots found a control
      over a subtitle in three places (pause button over a burned-in line
      and over a lifted cue on iPhone landscape; the end card over a cue):
      fixed with pure layout rules (transport, cue and end-card obstacles;
      a 22 % burned-in band) tested over five screens and two picture
      shapes; retaken screenshots looked at. Reviewer (MAL + acquisition)
      found the next episode could start after the screen was left, the
      countdown ran in the background, and a late rewatch-end answer
      still advanced: fixed with a tested `PlayerSession` coordinator.
      Second review found a blocker (a queued return could leave a hidden
      player playing and completing): fixed by flipping shown/hidden
      synchronously, one play gate, and tests that fire show/hide/
      background events with no settling, every order up to five. Third
      review: no blockers; its usability races (stuck paused, a pause not
      respected) fixed by one user-intent flag, property test widened to
      six start states with engine events interleaved (8,886 runs). My
      own `make ios-test` passed on each merged tip (255 playback tests).
      Real look (Writer, local server, read-only dev launch): the real
      AVPlayer engine resumed at the server's 893.6 s, not 0; only GETs
      plus the sign-in. **Not proven:** text subtitles from a real stream
      (no text-track episode locally; fixtures only), iPad landscape
      (tests only), real AVPlayer timing of hide/show and seeks, that an
      iPad tab switch fires the hide, the countdown and advance on the
      real engine, VoiceOver, Reduce Motion, a device. **Owner calls
      open:** a cap on untouched auto-advances; end-card Next on a
      not-ready episode shows Fetch (the web fetches at once); chrome
      hides while paused as on the web; nothing autoplays after an app
      background except a player that had not started. **For T15:** an
      episode ending over AirPlay with the app in the background loses
      its end report under today's rule. **For T8/T9:** skip the automatic
      demand when the device holds a copy.

- [ ] **T7 — First TestFlight build** (S, orchestrator; the owner's portal
      steps once). `ios/scripts/testflight.sh`; installs on the iPad and the
      iPhone and signs in against production. **First installable build.**
      2026-12-26, the part that needs no Apple account is merged:
      `ios/scripts/testflight.sh` (dry run by default, `--upload` to
      upload; refuses missing values, a key inside the repo, a dirty or
      unpushed checkout, a non-production base URL, a non-Release
      configuration), `make ios-testflight`, `ios-testflight-upload`,
      `ios-testflight-selftest` (in CI), the README's iOS section with
      the owner's checklist. Checked by the orchestrator: the self-test
      passes, the real repo refuses with no local files; the Writer's
      unsigned Release archive succeeded with the timestamp build number
      and the production URL in both Info.plists. **Not proven, needs the
      owner's account:** signing of the app and widget, the export, the
      upload, the install. Stays unticked until a build is installed and
      signs in on the iPad and the iPhone.

- [ ] **S2 — Spike: background download resume** (S–M; the owner's hands).
      Suspend, network drop with `If-Range`, system kill, force-quit,
      re-encode mid-download, SHA-256 time; `Authorization` inside
      nsurlsessiond (else risk R2's cookie fallback).
- [ ] **T8 — Download engine** (L, Validator) (FR-N4, FR-S9). Background
      URLSession, the `downloads.ts` state machine, small first, preparing
      poll, full fallback, integrity, space check.
- [ ] **T9 — Keep, trips, holdings, watched copies** (L; **Reviewer:
      acquisition + retention**; Validator) (FR-A17, FR-A12, FR-A15).
      Keep only from a Download press; trip auto-keep creates no want;
      copies leave only after an accepted completion; background refresh
      never posts `/keep`, `/demand` or `/offline` on its own.
- [ ] **T10 — Outbox and sync replay, offline playback** (M; **Reviewer:
      MAL writes**; Validator) (FR-S8). Records only from the user's own
      playback, mark and un-mark; replay to `/api/sync`.
- [ ] **T11 — Downloads page and offline launch** (M, sonnet; Validator).
      State sentences, Outbox problems row, offline launch into Downloads.
      **Second TestFlight build.**
- [ ] **T12 — Schedule, My list, Search, rewatch** (M–L; Reviewer: MAL
      writes, narrow; Validator) (FR-N2, FR-W7). No list or MAL call
      without a tap.
- [ ] **T13 — Trips UI and account sheet** (M, Validator) (FR-A12,
      FR-N1, FR-N2). Signed-in devices with revoke, notifications toggle
      placeholder, Safari links, sign out.
- [ ] **T14 — Web: signed-in devices and the iOS install hint** (S–M,
      Validator) (FR-N1, FR-U1). Account page devices list and revoke,
      Users tab revoke, the iOS hint behind a flag (off at cutover).
      **Third TestFlight build** after T12–T14.
- [ ] **T15 — AirPlay** (M, Validator; the owner's TV check) (FR-N7).
      Route picker, "Playing on …", subtitles on the TV, progress with the
      phone locked, local playback pauses on background, a device copy on
      the TV.
- [ ] **T15s — Media grants, server** (M; **Reviewer: media serving +
      auth**; Validator). **Conditional: only if S3 fails and the owner says
      yes to decision 5**; otherwise recorded here as not needed.
- [ ] **T16 — Push, server** (M–L; **Reviewer: auth + permissions**;
      Validator) (FR-N5). `services/push/`, `push_registrations` and
      `push_deliveries`, the push routes, `push_new_episodes` sweep,
      `httpx[http2]`, `APNS_*` env and warning.
- [ ] **T17 — Push, app** (M, Validator; the owner's device check) (FR-N5).
      Toggle → permission → registration; environment per build; a tap
      opens Show and never demands; one real production push.
- [ ] **T18 — Widget** (M, Validator) (FR-N6). Small, medium, large;
      snapshot fallback; sign-out empties it; tap opens Show; thumbnails ≤
      300 px. **Fourth TestFlight build** after T15–T18.
- [ ] **T19 — Integration, docs and cutover** (M, orchestrator +
      Validator). Suites green, one Alembic head, `ios/openapi.json`
      current, iOS CI green; deploy (backup, migrations, APNs env set by the
      owner, health, error-log count, site); final TestFlight build; the
      owner's device pass; PWA cutover (opened online once, Downloads shows
      no Outbox problems, removed from the Home Screen, iOS hint off).
- **DoD:** T0–T19 (with S1–S3 written up, and T15s done or recorded as not
  needed) ticked after the orchestrator's own verification; server suites
  green, `make lint` clean, `make ios-test` green, all CI jobs (including
  `ios`) green on main; a single Alembic head and `ios/openapi.json`
  matching the server; spec, architecture, roadmap and CLAUDE.md match the
  code; deployed (backup first, `alembic current` checked); a TestFlight
  build installed on the owner's iPad and iPhone; the owner's device pass in
  T19 done, each item recorded as shown or not shown (sign in, Home, Show,
  Player with remux, burn-in and live and subtitles above the controls in
  both orientations; a background download through to an offline launch in
  airplane mode; keep on an episode the server lacks; a trip; AirPlay to the
  TV; one real push; the widget; revoking the device from the Mac's web
  Account page signs the app out); the non-negotiables shown by tests and
  review — no MAL write except from user events, the live
  `expected_duration` rule, rewatch never writing, no demand or keep except
  from an explicit press, media only with a device session (or its grant,
  if decision 5 is ever approved), the subtitle rule on every Arc screen;
  **the PWA install hint retired on iOS** (the web app keeps working; the
  hint stops showing on iOS and iPadOS).
- Standing chore (from M23 T7 on): **TestFlight builds expire after 90
  days** — upload a fresh build at least every 90 days (on the owner's
  word), or the app stops opening on his devices.

### M17 — After the submission
Approved by the owner on 2026-09-18, contents picked by the orchestrator
from the "possible later" list (the owner may strike any). Starts after
M16's DoD is met and the professor's review is done.
- 2026-12-25 (owner): "Email for **account events only**: invite delivery
  and password reset/change. Explicitly **no** episode-ready or failure
  notifications (owner, 2026-09-18) — those stay in-app (FR-W6)." moved to
  **M22** (spec FR-E1–FR-E4; T5, T11, T12b).
- 2026-11-03 (owner): match review for batch files and the
  `downloads/batch/` leftover sweep moved to M21 (T7, T8).
- [ ] Selectable subtitle and audio tracks at play time (multiple renditions
      or on-the-fly selection) instead of one burned-in choice.
- [ ] Per-show language overrides (audio/subtitle), on the pattern of the
      per-show release-rule overrides.
- [ ] Hardware transcoding, decided against the host (spec §9 open decision).
- **DoD:** each item implemented or explicitly deferred with a dated
  decision; spec/architecture current; suites green in CI; deployed on
  production.

### Demo prep — the professor's walkthrough (after M16, before the review)
Raised 2026-09-10. The reviewer does not know anime and has no MAL account,
so the product has to explain itself. Scope to be decided with the owner
closer to the date; candidates:
- [x] Moved into M16 (2026-09-12): the demo account and the "How Arc works"
      page with the pipeline diagram and one sentence per external service —
      demo-account only
- [x] A live-status panel (jobs, integrations, VPN exit) the reviewer can open
      to see the system working, reusing the M14 admin data — **not doing** (owner, 2026-09-18: the Admin jobs tab covers it)

---

## Dependencies at a glance

```
M0 → M1 → M2 → M3 → M3b → M4
              M3b → M5 → M6 → M7 → M8 → M9 → M10 → M11 → … → M15 → M15.5 → M16
                                     M8 → M12
                                     M5 → M13
                                     M11 → M14 → M15 → M16
```

M4 (schedule) can proceed in parallel with M5–M6 once M3 lands.
M9 (MAL) can start after M3 for the OAuth/import half; the push half needs M8.

## Deferred / needs decision

- Hosting provider and budget — required by M11.
- Hardware transcoding — optional optimisation after M7 measurements.
- AirPlay media grant (M23 decision 5, spec §9) — open; asked only if spike S3
  shows the Apple TV does not carry the session.
