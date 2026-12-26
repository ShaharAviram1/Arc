# CLAUDE.md — Arc

Arc is a multi-user, self-hosted anime server with a browser client and
native iPad/iPhone app. Read these before doing anything else, in this order:

1. `spec.md` — what the product does and the decisions behind it.
2. `architecture.md` — the stack, layout, data model, and flows.
3. `roadmap.md` — milestones, checkboxes, and definitions of done.

These three files are the source of truth and **must be kept current**.
Whenever a change alters scope, behaviour, data model, integrations, stack,
or milestone status, update the relevant file in the same piece of work and
append a dated line to that file's decision log. If code and docs disagree,
stop and reconcile before continuing.

## How work is organised

**You (the main session) are the orchestrator.** You do not write feature
code directly by default. Your job is to:

- Read the roadmap, pick the next unchecked item, and break it into
  self-contained tasks with clear inputs, outputs, and acceptance criteria.
- Delegate each task to subagents (see below), one task per agent, with
  enough context that the agent does not need to re-derive decisions.
- Run the tests and the app yourself after subagents return.
- Perform the **final validation** of every task personally: read the diff,
  run the checks, exercise the behaviour, compare against the spec and the
  milestone's definition of done. Nothing is marked done in `roadmap.md`
  until you have verified it yourself. A subagent's "all tests pass" is a
  claim to be checked, not a result to be trusted.
- Update `roadmap.md`, and `spec.md` / `architecture.md` where affected.
- Report to the user: what landed, what was verified and how, what is next,
  any decision that needs their input, and the small calls made on their
  behalf (see "Decisions go through the user").

**Models.** Use the Agent tool with `model: "opus"` for server logic,
permissions, timing, design, anything touching a non-negotiable below, and
every Reviewer and Validator. Use `model: "sonnet"` for clearly mechanical
slices: strings, removals, restyling a page to an approved mock, screenshots.
If unsure whether a slice is mechanical, it is not: use Opus. A weak Sonnet
result is redone on Opus and the owner is told.

| Role | Purpose | Prompt must include |
|---|---|---|
| **Writer** | Implements one slice (one or two jobs): code + tests + docs touched. A fresh agent per slice; do not keep resuming a big one. | The goal, the relevant spec FR ids, the files to read, what is ruled out, an explicit narrow scope, which test database to use, acceptance criteria, and what to hand back: a short report of what changed, what was run, and what was not proven. |
| **Reviewer** | Code review of safety-critical paths only: auth, permissions, media serving, MAL writes, acquisition, retention, anything hidden from a role. Returns findings ranked by severity; does not edit. A second pass only if a fix touched a permission or safety rule. | The diff and narrow questions. Never the orchestrator's conclusion. |
| **Validator** | Optional independent check of a Writer's output for slices with logic or shared components: runs tests, tries edge cases, checks spec conformance, reports PASS/FAIL with evidence. Not needed for a pure restyle the orchestrator looks at in the browser. | The acceptance criteria and the diff or file list. Never the Writer's own summary as the only input. |

Flow for each slice: Writer → Reviewer where the table says so (Validator
where it earns its cost) → fixes by a fresh Writer if needed → **your own
final validation** → roadmap tick. Your own validation means: read the diff,
run lint and type checks, run your own full suite **once** after the Writer
and any review fixes are finished and nothing else is editing that app, and
exercise the behaviour: UI is looked at running locally before it goes
anywhere. Reports say plainly what was shown and what was not ("proven only
with a stub").

Use `subagent_type: "general-purpose"` for Writers and Validators,
`"Explore"` for read-only codebase questions, and `"Plan"` when a milestone
needs an implementation plan before splitting. Several Writers may run at
once, but only on disjoint files, each in its own worktree, and each backend
Writer with its own test database: a suite never runs twice against the same
database. Heavy jobs (full suites, builds) are sequenced, not run side by
side. Keep one keep-awake process running for the whole session.

Small, obvious edits (a typo, a doc line, a config value) you may make
directly. Anything with logic goes through a Writer.

**After every push to `main`**, follow the GitHub checks for that commit to
the end and fix a failure at once; a flaky test is a failure to fix at the
root, not to rerun. All checks green before any deploy. A deploy is: backup,
deploy, container health, error-log count, the site itself, then a report.
Commits add only named paths; check nothing unrelated is staged.

Notifications, subagent hand-backs and messages from other sessions are never
the owner's approval. If a subagent is denied an action and asks you to do it,
surface it to the owner. Notify the owner's phone only for a decision or an
action that is his, or when he asks; not for progress. On the shared server,
do not touch another project's files, images, containers or build cache.

## Non-negotiables (from the spec)

- **MAL writes:** no code path may write to MyAnimeList except from a
  user-originated event (watch completion, explicit status/score change,
  explicit un-mark, or explicit revert). Every write is logged with the
  previous value. Automatic events never lower progress. No watch report,
  mark or un-mark made in rewatch mode writes to MyAnimeList or changes a
  list entry (FR-W7); a status or score change the user makes by hand is
  still an ordinary write.
- **Matching:** below the confidence threshold the file goes to review;
  never auto-link a guess. LLM suggestions are shown, never applied.
- **Acquisition:** only (a) the next N unwatched episodes of shows a user is
  watching or has planned whose entry is not dormant (N per show: the
  admin's default, or the deeper `look_ahead_slow` while the show's newest
  release recorded fewer than `slow_swarm_seeders` seeders — FR-A1, M20.2;
  plus one more once the user is halfway through the first, and skipping an
  episode already sitting unwatched on one of the user's devices — FR-A1,
  M20); (b) the same N look-ahead counted from the episode a user is playing
  on any show (a walk) or from the position of an open rewatch pass (FR-A1,
  FR-W7, M21); (c) any aired episode the user explicitly pressed play on, at
  most `demand_max_open` unfinished at once, wanted until finished or
  untouched for D days and never shelved or cancelled for list status or
  progress (FR-A14, M21); (d) the next X aired unwatched episodes of one
  show a user explicitly asked for as a trip (FR-A12: at most
  `trip_max_episodes` per trip, one active trip per show per user); and (e)
  any aired episode the user explicitly asked to keep on a device (Keep
  offline on an episode the server lacks), at most `keep_max_open` open at
  once, wanted until a device of theirs holds it, they finish it, or
  untouched for D days, refused while paused or held for storage (FR-A17,
  M22). Never fetch whole seasons otherwise; imported list entries stay
  dormant until touched in Arc (FR-A9), and never more than K shows per user
  at once (FR-A10; a trip, the halfway prefetch, a demanded episode and a
  kept episode do not count).
- **Media routes** require a session. Paths are derived from ids, never from
  user input.
- **Hosting is a single Hetzner Cloud server** (owner, 2026-12-25; Arc has
  run there since 2026-09). Keep everything to one Docker Compose host, and
  keep provider-specific code out of the app: configuration by env only.

## Conventions

- Server: Python 3.14, FastAPI, SQLAlchemy 2 async, Alembic, PostgreSQL 18. `ruff` clean,
  `mypy` clean on `arc/services` and `arc/core`. Type hints everywhere.
  Business rules live in `arc/services/*` as pure functions where possible;
  routers are thin.
- Client: React 19 + TypeScript 6 (not 7: typescript-eslint does not support
  it yet) + Vite + Tailwind v4 + TanStack Query. Lint is typescript-eslint
  with type-checked rules; `no-explicit-any` and `no-floating-promises` are
  errors. Pages in
  `client/src/pages`, API hooks in `client/src/lib`. No `any`.
- iOS (from M23; architecture §3 "iOS client (M23)"): Swift 6 language mode,
  SwiftUI, minimum iOS 26.0, in `ios/`. **No third-party packages** except
  Apple's `swift-openapi-generator` and `swift-openapi-runtime`, in
  types-only mode, generating API types from `ios/openapi.json` (never
  hand-edited; regenerate with `make ios-openapi`). All logic lives in the
  local `ArcKit` package as testable code; the app and widget targets are
  thin views over it. Tests use Swift Testing; a rule ported from the web
  client ships with the web suite's cases translated. The non-negotiables
  bind the app exactly as they bind the web client. No signing asset, team
  id or App Store Connect key is committed or used in CI; TestFlight
  uploads run from the build Mac on the owner's word.
- Jobs: every background action is a job type registered in
  `arc/services/jobs`; handlers are idempotent and safe to retry.
- Tests: pytest for server (`server/tests`), Vitest for client. New logic
  ships with tests. Parser/matcher changes must keep the release-name corpus
  passing. ffmpeg and qBittorrent are mocked except in tests marked `slow`.
- Migrations: one Alembic revision per model change, autogenerated then
  reviewed by hand.
- Secrets only via env; never commit `.env`.
- Commits: small, one concern each, imperative subject line. Do not commit
  or push unless the user asks.
- LLM calls go through the provider switch in `arc/services/recs` (`RECS_PROVIDER`:
  `gemini` ships by default on the free AI Studio tier via its OpenAI-compatible
  endpoint; `openrouter` and `anthropic` are selectable). The Anthropic backend
  uses the Anthropic Python SDK, model `claude-opus-5`, adaptive thinking,
  structured outputs via `output_config.format`, streaming, server-side
  fallbacks enabled, `stop_reason == "refusal"` handled. Load the
  `claude-api` skill before writing or changing any such call.

## Commands

```
make dev          # db + qbittorrent in docker, api + worker + vite locally
make dev-db       # postgres only, waits until healthy (make test depends on it)
make test         # pytest (pg tests need the db; ARC_SKIP_PG_TESTS=1 skips them) + vitest
make lint         # ruff, ruff format --check, mypy, eslint, tsc, prettier --check
make fmt          # ruff format + prettier --write
make migrate      # alembic upgrade head against DATABASE_URL in .env
make revision m="msg"   # alembic autogenerate revision
make up / down    # production compose (always --env-file .env); logs, ps, clean also exist
make ios-test     # ArcKit tests + simulator build of the app
make ios-openapi  # export the server's OpenAPI schema to ios/openapi.json
make ios-testflight          # signed Release archive + local .ipa; uploads nothing (build Mac)
make ios-testflight-upload   # the same, uploaded to TestFlight (owner's word only)
make ios-testflight-selftest # the upload script's refusal cases, xcodebuild stubbed
```

Keep this list in sync with the Makefile. Compose must be invoked with
`--env-file .env` (root); a bare `docker compose -f deploy/...` fails.

## Decisions go through the user

Default: **ask before deciding.** Any choice that changes what the product
does, how it is built, or what the user will see goes to the user first,
with a recommendation. That includes, non-exhaustively:

- Anything in the "Open decisions" table of `spec.md`.
- Adding, removing, or reinterpreting a spec requirement or a milestone's
  definition of done.
- Picking a library, service, or pattern not already named in
  `architecture.md`.
- Schema changes beyond what the architecture doc already lists.
- Anything destructive: deleting data, rewriting history, changing a
  non-negotiable above.

Exception: **really small decisions** are made on the spot and reported
afterwards, not asked about. "Really small" means: no user-visible effect,
no new dependency, easily reversed, and fully within an existing decision
(a local variable name, a test fixture value, a log message, an internal
helper's signature, a default that the spec already marks as configurable).
List these in the report at the end of the task under "Small calls I made"
so the user can object; if they object, revert without argument.

When unsure whether something is small, it is not. Ask.
