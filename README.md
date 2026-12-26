# Arc

[![CI](https://github.com/ShaharAviram1/Arc/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ShaharAviram1/Arc/actions/workflows/ci.yml?query=branch%3Amain)

Arc is a multi-user, self-hosted anime server with a browser client: it keeps
track of what you and the people you invite are watching, acquires the next
unwatched episodes on its own, transcodes them to browser-playable HLS with
burned-in subtitles, and streams them back. It syncs progress with
MyAnimeList and can argue a case for what to watch next.

The three documents below are the source of truth and are kept current with
the code: [spec.md](spec.md) (what it does and why),
[architecture.md](architecture.md) (stack, layout, data model, flows), and
[roadmap.md](roadmap.md) (milestones and their definitions of done).

## Prerequisites

- [uv](https://docs.astral.sh/uv/) — manages the Python 3.14 toolchain and
  the server's virtualenv (`uv python install 3.14` if you have no 3.14 yet)
- Node 24 and [pnpm](https://pnpm.io/) — for the client
- Docker with Compose v2+ — for Postgres, qBittorrent, and the production stack
- ffmpeg is **not** needed to run the production stack: it ships inside the
  server image. `make dev` runs the worker on the host, so transcoding
  anything locally (M7) needs an ffmpeg **built with libass** — Homebrew's
  `ffmpeg` has none, so install `ffmpeg-full` and point `FFMPEG_BIN` /
  `FFPROBE_BIN` at it. Without one, everything else still runs and the `slow`
  test skips itself

## Running locally

```bash
cp .env.example .env      # dev-safe defaults; edit before deploying anywhere
make dev
```

`make dev` starts Postgres and qBittorrent in Docker, waits for the database,
then runs the API, the worker and the Vite dev server on the host with hot
reload. Ctrl-C stops all three; the containers keep running (`make down`).

- Client — <http://localhost:5173>
- API docs — <http://localhost:8000/docs>
- Health — <http://localhost:8000/api/health>
- qBittorrent Web UI — <http://localhost:8080> (dev only; in production it is
  bound to the internal Docker network)

### qBittorrent's first-run password

`linuxserver/qbittorrent` (4.6+) will not take a password from the
environment. On the container's **first** start it generates a temporary one
and prints it to the log; set a permanent one to match `QBIT_PASS` in `.env`
(default `admin` / `adminadmin`) once, and it is kept in the `qbit_config`
volume from then on:

```bash
docker logs arc-qbittorrent-1 | grep -i "temporary password"
TMP=<the password it printed>
curl -c /tmp/qb -H 'Referer: http://localhost:8080' \
     -d "username=admin&password=$TMP" \
     http://localhost:8080/api/v2/auth/login
curl -b /tmp/qb -H 'Referer: http://localhost:8080' \
     --data-urlencode 'json={"web_ui_password":"adminadmin"}' \
     http://localhost:8080/api/v2/app/setPreferences
```

In dev the container's `/data/downloads` is bind-mounted to the repository's
`data/downloads` (`deploy/docker-compose.dev.yml`) so the worker, which runs
on the host, can open the files qBittorrent finished. Point `DATA_DIR` at that
same `data/` directory — from `server/` that means an absolute path, e.g.
`export DATA_DIR="$PWD/../data"` — or the worker will look for the downloads
under `server/data`. Production keeps the `arc_data` named volume, shared
between `api`, `worker` and `qbittorrent`, and needs none of this.

`.env` holds host-side URLs (`localhost`); Docker Compose overrides
`DATABASE_URL` and `QBIT_URL` for the `api` and `worker` containers with the
`db` / `qbittorrent` service hostnames. So the api and worker can also be run
one at a time from `server/`, with the database up (`make dev-db`) and no
exports of any kind:

```bash
cd server
uv run uvicorn arc.main:app --reload --port 8000
uv run python -m arc.worker
```

Database:

```bash
make dev-db               # just Postgres, in Docker, waited for until healthy
make migrate              # alembic upgrade head
make revision m="…"       # autogenerate a migration, then review it by hand
```

## Tests and linting

```bash
make test                 # pytest (server) + vitest (client); starts the db first
make lint                 # ruff check, ruff format --check, mypy, eslint, tsc, prettier --check
make fmt                  # ruff format + ruff check --fix + prettier
```

Server-only, from `server/`:

```bash
uv sync
uv run pytest
uv run ruff check . && uv run ruff format --check . && uv run mypy arc
```

The server tests marked `pg` run against a throwaway `arc_test` database
(override with `TEST_DATABASE_URL`), which they create and migrate on first
use. They fail loudly if Postgres is not running — start it with `make
dev-db`, or set `ARC_SKIP_PG_TESTS=1` to skip them on a machine without
Docker.

### Continuous integration

`.github/workflows/ci.yml` runs on every push to `main` and on every pull
request, as three parallel jobs: **server** (pytest against a `postgres:18`
service container, with coverage), **client** (Vitest with V8 coverage), and
**lint** (the six commands `make lint` runs, one step each, so a red X names
the tool). No secrets are needed — every external service is mocked, and the
two test groups that reach a real one are deselected: `slow` (real ffmpeg) and
`live` (the recommendation provider). Each job prints its line coverage into
the run summary and uploads its report as an artifact — `server-coverage`
(`coverage.xml`, Cobertura) and `client-coverage` (`lcov.info`).

## iOS app

The native iPad/iPhone app lives in `ios/` (architecture §3 "iOS client
(M23)"). It is distributed only through private TestFlight builds uploaded
from the build Mac.

**Requirements.** macOS with Xcode 26 or newer and an iOS 26+ simulator
runtime (`xcodebuild -downloadPlatform iOS`). No third-party tools.

```bash
make ios-test       # ArcKit tests + an unsigned simulator build of the app and widget
make ios-openapi    # regenerate ios/openapi.json after a server API change
```

**Against a local server in the simulator.** Run `make dev`, then build for
the simulator with the base URL on the command line (on the command line
`//` is fine; in an xcconfig it must be written `/$()/`). The build must be
**ad-hoc signed**: an unsigned build (`CODE_SIGNING_ALLOWED=NO`, what
`make ios-test` makes) cannot use the Keychain (error -34018) and so cannot
sign in.

```bash
cd ios
xcodebuild -skipPackagePluginValidation build -project Arc.xcodeproj -scheme Arc \
  -destination 'platform=iOS Simulator,id=<udid>' -derivedDataPath .build/DerivedData \
  CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY=- ARC_BASE_URL=http://localhost:8000
xcrun simctl install booted .build/DerivedData/Build/Products/Debug-iphonesimulator/Arc.app
SIMCTL_CHILD_ARC_DEV_EMAIL=<email> SIMCTL_CHILD_ARC_DEV_PASSWORD=<password> \
  xcrun simctl launch booted dev.atomworks.arc -arcDevSignIn
```

`-arcDevSignIn` exists only in Debug builds. It reads the two credentials
from the environment, and signs in only when the base URL's host is
`localhost`, `127.0.0.1` or `::1`. Without it, sign in by hand in the app.

### TestFlight

`ios/scripts/testflight.sh` archives the Release build (app and widget,
automatically signed), stamps `CFBundleVersion` with the UTC time
(`YYYYMMDDHHMM`) on the command line, and exports it with an App Store
Connect API key. Nothing secret is in the repo or in CI. It runs on the
build Mac only, on the owner's word.

```bash
make ios-testflight            # archive + export a local .ipa under ios/build/testflight/<build>/; uploads nothing
make ios-testflight-upload     # archive + upload to App Store Connect (internal testing only)
make ios-testflight-selftest   # the script's refusal cases, xcodebuild stubbed (also run in CI)
```

The script refuses to start if any of these is true: a value is missing, the
`.p8` key is inside the repo, the tree is dirty, HEAD is not on
`origin/main`, the base URL is not the production https origin in
`ios/Config/Base.xcconfig`, or the configuration is not Release. A dry run
may pass `--allow-dirty`; an upload may not. Each run writes
`build-info.txt` (commit, build number, version, bundle id) next to the
archive. Logs are written there with the key values redacted.

**The owner's one-time steps** (in order):

- [ ] Xcode → Settings → Accounts: sign in with the Apple Developer account
      (2FA).
- [ ] Register the identifiers, if automatic signing does not do it on the
      first archive. App IDs:
  - `dev.atomworks.arc` (the app), with capabilities **Push Notifications**
    and **App Groups**.
  - `dev.atomworks.arc.widget` (the widget), with **App Groups**.

  App Group: `group.dev.atomworks.arc`, assigned to both App IDs. Keychain
  Sharing (`<Team ID>.dev.atomworks.arc.shared`, app and widget) and
  Background Modes (`audio`, `fetch`; app only) are set by the project and
  need no portal registration.
- [ ] App Store Connect → Apps → New App: iOS, name **Arc Anime**, bundle id
      `dev.atomworks.arc`, any SKU.
- [ ] App Store Connect → Users and Access → Integrations → App Store Connect
      API: create a Team key with the **App Manager** role. Download
      `AuthKey_<KEY ID>.p8` (it can be downloaded only once) and save it
      **outside the repo**, e.g. `~/.appstoreconnect/private_keys/`.
- [ ] `cp ios/Config/Local.xcconfig.example ios/Config/Local.xcconfig` and set
      `DEVELOPMENT_TEAM` (developer.apple.com → Membership details).
- [ ] `cp ios/.testflight.env.example ios/.testflight.env` and fill in the key
      id, the issuer id and the `.p8` path. Both files are gitignored.
- [ ] `make ios-testflight`: a dry run that proves signing and export without
      uploading.
- [ ] App Store Connect → the app → TestFlight: create an internal testing
      group and add yourself.
- [ ] Install TestFlight on the iPad and the iPhone.

**An upload.** From a clean checkout of a pushed `main`, run
`make ios-testflight-upload`. App Store Connect then processes the build
(minutes to an hour), the internal group gets it in TestFlight, and it
expires after 90 days.

## Layout

```
server/     FastAPI app (arc.main), worker (arc.worker), CLI (arc.cli), Alembic, pytest
client/     React + TypeScript + Vite SPA, and the Dockerfile that builds it into Caddy
deploy/     docker-compose{,.dev,.host}.yml, Caddyfile, backup.sh/restore.sh, README (the runbook)
scripts/    dev.sh (what `make dev` runs) and the capture_*.py fixture recorders
```

## Operator commands

`python -m arc.cli` is the handful of things that have to be done on a host
with no browser session yet. Every command is idempotent, so re-running one
after a half-finished deploy is safe.

```bash
cd server
uv run python -m arc.cli status         # users, lists, episodes, jobs, disk, source health
uv run python -m arc.cli invite --email prof@example.edu     # prints the link, once
uv run python -m arc.cli warm-catalogue                       # season cache + refresh sweep
uv run python -m arc.cli import-catalogue                     # offline catalogue, now
uv run python -m arc.cli demo-list --user-email prof@example.edu \
    --add "Sousou no Frieren" --add "Vinland Saga" \
    --status watching --progress 3
uv run python -m arc.cli recs --user-email prof@example.edu    # one picks run
uv run python -m arc.cli remake-copies --trip 4                # re-make a trip's copies with the current OFFLINE_* settings
uv run python -m arc.cli redo-copies --trip 5 --failed         # redo a trip's failed copies from a freshly fetched source
uv run python -m arc.cli trip-device --trip 6 --device <UUID>  # give a trip to one device (--clear: any device may claim it)
```

In production the same commands run inside the api container, which already
knows where the database is:

```bash
docker compose --env-file .env -f deploy/docker-compose.yml \
  run --rm api python -m arc.cli status
```

On a host whose `.env` sets `ARC_DATA_DIR`, add `-f
deploy/docker-compose.host.yml` to that invocation, exactly as the `make`
targets do — see [deploy/README.md §2.2](deploy/README.md).

- `invite` — a seven-day, single-use link (`--expires-in-hours` up to 720).
  Printed once: Arc stores only `sha256(token)`. `--admin` promotes an address
  that already has an account — invites carry no role, so the order is
  invite → accept → `--admin`.
- `warm-catalogue` — queues the season pre-cache (what the schedule renders
  from) and a refresh of every followed show, which is what fills in covers and
  episode counts. The worker queues the season pre-cache itself at start-up
  when it has never run or the current season has no cached rows (FR-C7), so
  this is mostly about the refresh sweep — and about asking for both again
  without waiting for 03:30 UTC.
- `import-catalogue` — downloads and imports the offline catalogue (manami's
  anime database + Fribb's id map, ~14 MB, about half a minute) instead of
  waiting for the weekly job on Monday at 03:30 UTC. The worker also runs it
  once at start-up when the tables have never been filled, so this is for a
  run you want to watch. Replaces what it imported
  last time, and does nothing at all when neither file has changed. Exits 1 if
  either source failed; the tables of a source that failed are untouched.
- `demo-list` — adds shows to a user's list, looked up by title through the
  catalogue, so a new user's first Home page is not empty. It prints the title
  it matched. One invocation seeds one `--status` group (default `watching`)
  with one `--progress`, so a plausible list is a few runs rather than one long
  command line. (Its `--demo` flag was removed in M21 with the demo account,
  spec FR-D5, 2026-11-03; the name is historical.) A list entry is what
  drives acquisition, so
  this will start Arc looking for episodes unless acquisition is paused.
- `recs` — produces one recommendation run for an account through the same
  service the Recommendations page uses, so a seeded account's page has
  content without anybody signing in as it. The one command here that is not
  idempotent: a run spends one of the ten a user gets per day.
- `status` — read-only; safe against a live deployment.

## Deploy

Everything runs on a single Docker Compose host: `caddy` (TLS + the built
client), `api`, `worker`, `db`, `qbittorrent` behind a `gluetun` WireGuard
sidecar, and a `backup` sidecar ([architecture.md §8](architecture.md)).

Only the torrent client uses the VPN, and it has no other route out —
`COMPOSE_PROFILES=vpn` in `.env` (the default) is the switch, `novpn` runs
qBittorrent on the host's own address instead. Arc also tells the client not
to seed and caps its upload. Both are in
[deploy/README.md §5](deploy/README.md); `make dev` never uses the VPN.

```bash
cp .env.example .env      # then fill in the production keys — see below
make up                   # build, migrate, start
```

After a deploy, reload Arc on every device: an old client cannot start a
trip (422) and keeps retrying a refused trip confirmation until it is updated.

`make up` is three steps in order: `docker compose build`, then the migration
as a one-off `api` container (`… run --rm api alembic upgrade head`), then
`up -d`. The client is built **inside** the image by `client/Dockerfile`, so
the host needs no Node and there is no `client/dist` to keep in step.

Production keys that must be real before `make up` — `PUBLIC_HOST`,
`PUBLIC_URL`, `SECRET_KEY`, `FERNET_KEY` (generate once, **never rotate**),
`POSTGRES_PASSWORD`, `MAL_CLIENT_ID` / `MAL_CLIENT_SECRET`, `MAL_REDIRECT_URI`
(`https://<host>/api/mal/callback`, registered on the MAL application too),
`QBIT_PASS`, the `WIREGUARD_*` values from the VPN provider's config file
(unless `COMPOSE_PROFILES=novpn`), `BOOTSTRAP_ADMIN_*` for the first boot, and
`GEMINI_API_KEY` for the recommendations (`RECS_PROVIDER=gemini` by default;
`OPENROUTER_API_KEY` is the paid fallback and `ANTHROPIC_API_KEY` only for an
`anthropic` chain entry or match suggestions). Arc checks the list itself: in production the api and worker log
one ERROR per key that is missing or still an example value, and
`GET /api/health` reports the count as `config_warnings` (a healthy deployment
answers `0`).

Backups: the `backup` service dumps Postgres nightly into the `backups`
volume and keeps 14 days.

```bash
make backup                                  # take one now
make backups                                 # list them
make restore file=<name>.sql.gz              # over the live database
make restore file=<name>.sql.gz db=arc_check # into a scratch db, to verify one
```

Raw `docker compose` invocations must be run from the repository root with
`--env-file .env`, because `.env` lives at the root rather than in `deploy/`:

```bash
docker compose --env-file .env -f deploy/docker-compose.yml ps
```

and must add `-f deploy/docker-compose.host.yml` after it wherever `.env` sets
`ARC_DATA_DIR`, since that override is what binds the media volume to the data
disk.

**The full runbook is [deploy/README.md](deploy/README.md)**: host
requirements and disk sizing, DNS, the whole `.env` table, registering the MAL
redirect URI, qBittorrent's first-run password in production, the first login
and the professor's invite, seeding a fresh deployment, pausing and resuming
acquisition, the VPN (getting a WireGuard config, verifying the tunnel, running
without it), logs, backups and restore, upgrading, and a troubleshooting table.

The host is a Hetzner Cloud CPX22 with a 100 GB volume ([spec.md §9](spec.md));
the runbook assumes nothing about the provider beyond its own requirements
section.
