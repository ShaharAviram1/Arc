# Arc — Project Specification

> Living document. Update whenever scope, behaviour, or a decision changes.
> Last updated: 2026-12-26. Companions: [architecture.md](architecture.md), [roadmap.md](roadmap.md), [CLAUDE.md](CLAUDE.md).

## 1. Summary

Arc is a self-hosted, multi-user anime server with a browser client and,
from M23, a native iPad and iPhone app (§4.12). The
server owns a shared episode library: it acquires episodes from Nyaa based on
what users are watching, matches messy release filenames to real titles,
prepares each episode for browser playback ahead of time, streams it, tracks
per-user progress, and keeps each user's MyAnimeList (MAL) list in step with
what they actually watched. Catalogue data and the airing schedule come from
AniList. Recommendations are produced by an LLM with a short argued case per
pick.

The client is the face: continue watching, what you are behind on, the
seasonal schedule, a show page, an in-browser player, search/add, and (phase
2) recommendations, match review, and admin.

**Arc is a cache in front of the indexer rather than a collection** (owner's
product decision, 2026-10-13, M20). It keeps one episode ready per watcher —
the next one, plus the one after once they are half-way through it — fetches
just in time, skips what a user's device already holds, and fetches on demand
when somebody presses play on any aired episode (M21; until then only on an
episode their window covered). Two users a few
episodes apart on one show may cause the episodes between them to be fetched,
deleted and fetched again; that cost is accepted.

The site is hosted publicly, at `arc.atomworks.dev` since 2026-09-09 (§9). It
was first built for a course, which ended on 2026-10-15; since then the owner
is its only user, and uses it daily.

## 2. Users and roles

- **Multi-user from day one.** Every user has their own watch history, list
  states (watching / planned / dropped / completed / on hold), MAL link,
  recommendations, and acquisition wants.
- **Auth:** email + password. Registration is invite-only: an admin creates an
  invite link (since M22 it may be emailed); the invitee sets a password. No
  open sign-up. Since M22 a password can be reset through an emailed link
  ("Forgot password?") or a link an admin makes, and changed while signed
  in; a reset or a change ends the user's other sessions (FR-E1–FR-E4).
- **Roles:** `admin` and `user`.
  - Admin: manage users and invites, edit acquisition rules (preferred
    groups, resolution, look-ahead N), edit retention settings, view storage
    and job queues, resolve match-review items, delete files.
  - User: everything else (watch, track, add shows, request acquisition via
    their own list, link MAL, get recommendations, resolve match-review
    items — any signed-in user may resolve any item, which M14 left as it
    was and M16 has not narrowed; the queue is global, per FR-D4).
- Each user has a timezone (detected at signup from the browser, editable
  from the Schedule page); schedule and air dates render in it.
- Sessions: HTTP-only secure cookie sessions. Passwords hashed with Argon2.

## 3. Domain model (conceptual)

- **Anime** — a title with an internal id and external ids as known
  (AniList id, MAL id; at least one present), titles in romaji/english/native, format, episode count, season, airing status, cover,
  genres, tags, studio, relations, next-airing episode). Cached locally and
  refreshed periodically.
- **Episode** — belongs to an Anime; number, title, air date (from AniList
  airing schedule), and a state machine (see §6).
- **MediaFile** — a downloaded source file on disk, linked to an Episode once
  matched. Holds parse results and match confidence.
- **Rendition** — the browser-ready output for an Episode (HLS playlist plus
  segments): a remux with a WebVTT subtitle track by default, or a burn-in
  transcode as the fallback (FR-P1, FR-P7). One per episode.
- **User**, **Invite**, **Session**, **PasswordReset** (M22: one reset
  link's life — who asked, how it was delivered, when it expires, was sent
  and was used; FR-E2, FR-E3).
- **ListEntry** — (user, anime) → status, progress (episodes watched), score,
  source of last change (arc / mal), MAL sync state.
- **WatchProgress** — (user, episode) → position seconds, duration, completed
  flag, first completion, latest finish (M21), updated at.
- **Rewatch** — (user, anime) pass: when it started, when and why it ended
  (turned off, or finished). At most one open pass per user and show (FR-W7,
  M21).
- **Walk** — (user, anime) → the episode the look-ahead starts after, from
  the user's latest play, and when it last moved (FR-A1, M21).
- **PackPick** — a season pack waiting for a person to say which of its
  files is the wanted episode, and how it was resolved (FR-A4, M21).
- **MalLink** — per user: OAuth tokens, MAL username, last import/sync time.
- **MalWriteLog** — every write Arc made to MAL: what, when, why, previous
  value, result. Append-only.
- **AcquisitionWant** — (user, episode) derived interest; drives what to
  fetch. Computed from the user's list status and progress, walks and
  rewatch passes (FR-A1, FR-W7), plus demands (FR-A14), keeps (FR-A17,
  M22) and trips (FR-A12).
- **Torrent** — a Nyaa release chosen for an Episode: magnet/info hash,
  group, resolution, seeders at pick time, qBittorrent state.
- **Job** — background unit of work (scan, match, transcode, mal-sync, fetch,
  cleanup) with status, attempts, error, timestamps; since M22 also a stop
  request and the job's last log lines. A **job type pause** stops new jobs of
  one type from starting (FR-D6).
- **RecommendationRun** — (user, prompt) → list of picks with argued cases,
  the candidate pool used, model, timestamp.

## 4. Functional requirements

### 4.1 Catalogue and schedule (AniList)
- FR-C1 Search the catalogue by title from the client; show results with
  cover, year, format, episode count. The search order is **cached rows, then
  the offline catalogue, then the live source's page** (M15.5): the shows Arc
  already has are matched locally and listed first, the weekly-imported offline
  database answers next — by any of the thirty-odd names a show has been
  released under — and the live page follows. So a show is findable while the
  catalogue is down whether or not Arc has seen it before, and by any word of
  any of its titles rather than only from the start of one.
- FR-C2 Add an anime to the user's list in any status. Adding creates or
  refreshes the local Anime record.
- FR-C3 Seasonal schedule: for the current season (and prev/next), list shows
  with air time in the user's timezone. Shows the user follows are
  highlighted. "Add to planned / watching" from the schedule. The **current**
  view is a calendar of concrete dates in the user's timezone (Monday of this
  week through six days after today): each day lists exactly the shows with
  an episode airing on that date — by the cached next-airing slot, an episode
  dated that day, or, for an airing show with no dated episodes, the weekly
  slot one week before its next one once that time has passed — and nothing
  else. A show that has ended is on no day except the dates its episodes
  really aired (a finale this week is on its date); it stays a show of the
  season for Browse and Home's season listings. A show that has not
  started is on no day until its premiere date, and until then sits beside
  the grid with "Starts 14 Oct" when its date is known; an airing show with
  nothing in the dates on screen reads "Next 13 Oct". Shows count whatever
  season they are tagged with — a two-cour show, a long-runner, or next
  season's premiere in the week the season turns over — and the card names
  that season. Two episodes of one show on one date are both named ("Ep
  3–4"). Home's "Airing this week" list (M22; "This week" until then) lists
  the followed shows airing today
  and on the six dates after it. The prev/next views stay the shows of the
  season being browsed, grouped by weekday.
- FR-C4 Per followed show, know which episodes have aired and how many the
  user has not watched ("behind by N"). Published air dates that the rest of
  the list contradicts are not believed: a finished show has no future
  episodes, and an episode dated after a later one is shown as an estimate and
  treated as having aired with its neighbour.
- FR-C5 Refresh airing data at least daily and within one hour of a followed
  show's scheduled air time.
- FR-C6 Catalogue fallback: when AniList is unreachable, disabled, or
  failing, search, show pages, list changes, and the season view keep working
  from the MyAnimeList official API (read-only, client-id auth). Air dates
  obtained that way are synthesised from the broadcast slot and marked as
  estimated in the UI until AniList data replaces them. Shows are identified
  internally, with AniList and MAL ids attached as they become known, so a
  show first seen through MAL is the same show once AniList returns.
  Extended 2026-09-11 (M15.5): a weekly-imported offline catalogue (the
  manami anime-offline-database plus Fribb's cross-id map) is consulted first
  for search, matching and id mapping, so those never depend on a live API;
  TMDB, reached through that id map, supplies key art, episode stills and
  credits when AniList has not, and never overwrites AniList-provided values,
  and the art it is asked for covers every show the home page's hero can offer
  — including the long-runners carried into the week by being on air rather
  than by a season tag (owner, 2026-09-17: One Piece had never once been asked
  for a backdrop);
  opening a show's page asks for its missing pictures (they appear without a
  reload), and where the id map cannot reach the show — or the deployment has
  no TMDB key — an episode row or card with no still of its own falls back to
  the show's backdrop and then to its key visual, framed in the 16:9 slot
  rather than left as a placeholder (owner, 2026-09-17; the caption that used
  to explain the empty box is gone, since the artwork is a better answer than a
  sentence about the absence of it).
  A record no live source has answered for carries a quiet "via offline
  catalogue" caveat wherever it is shown — the counterpart of "via MAL" — and
  that caveat disappears on its own once AniList or MAL fills the record,
  because the UI reads the record's current source and nothing else.
- FR-C7 The current season's catalogue is pre-cached daily so the schedule
  survives an outage of both sources.

### 4.2 Acquisition (Nyaa via qBittorrent)
- FR-A1 For each user and each show in status `watching` or `planned` **whose
  entry is not dormant** (FR-A9), the server keeps the next **N** unwatched
  episodes available (N configurable by admin, **default 1**, owner
  2026-10-13), counted from that user's furthest watched episode. **Thinly
  seeded shows** (owner 2026-10-20): a show whose newest fetched release with a
  seeder figure — single or season pack, a re-fetch whose figure was cleared
  skipped — recorded fewer than `slow_swarm_seeders` seeders keeps
  `look_ahead_slow` episodes ahead instead (default 3; never fewer than N, and
  N = 0 empties the window and stops what it was fetching — a demand is
  still honoured). It is derived at every reconciliation and
  stored nowhere, like the halfway prefetch below, and everything else here
  (prefetch, device skip, FR-A9, FR-A10) applies to that show's N unchanged. A
  want whose episode is already **downloading** is **not cancelled** because
  the window shrank under it — the show stopped counting as thin, or N was
  turned down to anything but 0; it ends on the first reconciliation after the
  episode stops downloading (downloaded or matching, before it is ready), and
  from then on its files are retention's, as for any ready episode outside the
  window. So a swarm figure that moves with each tracker scrape cannot cancel
  and restart one download. A search is not protected (releasing it loses no
  bytes). For
  airing shows, the newest aired episode is fetched on its air day. **Halfway
  prefetch** (M20): while the user's position on the first episode of the
  window is at least 50 % and below the 90 % completion mark (FR-S4), the
  window reaches one episode further (`p+1 … p+N+1`), if that episode has
  aired. It is computed from list and watch progress and stored nowhere, so it
  is still "the next unwatched episodes"; crossing 50 % triggers the
  recompute (FR-S4). The prefetched episode is outside FR-A10's cap, like a
  demand: it is fetched even while the show waits for a slot and never makes
  the show take one. **Device skip** (M20, owner 2026-10-13, reversing the
  2026-10-06 rule that such an episode was "not left out"): an episode a device
  of the user holds unwatched — a delivered, unreleased trip copy (FR-A12) or a
  download the device reported within the last 14 days (FR-A15) — is left out
  of that user's window, and the window does **not** slide past it to a later
  episode; the halfway prefetch skips the same way. Watching such an episode on
  another device is play on demand (FR-A14). Nothing outside this window is
  fetched, and no more of it at once than FR-A10's per-user cap allows — the
  exceptions being a trip (FR-A12) and a demanded episode (FR-A14), each
  something a user asked for explicitly (a sample, FR-A8, was a third until
  M21 folded it into the demand).
  **Walking a show** (M21, owner 2026-11-03: "after a clicked episode plays,
  the normal N look-ahead applies from that position"). Once a user plays
  episode k of **any** show — on the list or not, in any status — the same
  window runs from that position as well: from k−1 while k plays, from k once
  it is finished, with the show's own N (thin-swarm N included), its own
  halfway prefetch and its own device skip. The walk is the user's latest
  play on the show, kept by the server; a report older than the walk's last
  move (an offline replay, FR-S8) does not move it. It lapses once the user
  has not played the show for **D** days, when the user sets the show
  dropped, on hold or completed in Arc after the walk last moved, or when
  FR-W5 auto-completes it; while a rewatch pass is open, only a walk that
  moved since the pass began counts. A lapsed walk's leftover wants are
  shelved (FR-T1's G-day grace). A walk touches no list entry and writes nothing to
  MyAnimeList. **A rewatch pass** (FR-W7) does the same from its own
  position — the highest episode finished in the pass, 0 before the first —
  and while a pass is open the show's list window is suspended. A show's
  window is the **union** of the windows it has (list or rewatch, and walk),
  each with its own prefetch and skip, so a walk behind the list position (a
  user re-playing an old episode of a listed show) adds its own few episodes.
  When a wanted episode has been watched past, the want is **deleted** (its
  completion is retention's anchor) while the user still follows the show —
  watching/planned and not dormant, walking it, or rewatching it — and
  shelved otherwise. N = 0 empties every window; a demand (FR-A14) is still
  honoured, and pausing acquisition remains the hard stop.
- FR-A2 Wants from all users are merged: an episode is fetched once even if
  several users want it.
- FR-A3 Release selection uses ranked, admin-editable rules:
  1. preferred release groups (ordered list),
  2. preferred resolution (default 1080p, fallback 720p),
  3. seeders (more is better),
  4. Nyaa "trusted" flag.
  Per-show overrides for group and resolution are allowed; an admin edits them
  **on the show page** ("Release rules for this show", a control only an admin
  sees) and in **Admin → Rules**, where every existing override can be changed
  or removed (M16, owner 2026-09-18). An override naming neither field is the
  same thing as having none. **An English dub
  ranks below every subbed candidate** and is never chosen while one exists
  (owner, 2026-09-14): a dub is not a worse copy of the episode, it is the
  episode in the wrong language, so it outranks all four rules above — both of
  the releases Arc picked on 2026-09-13 won on seeders. It stays a ranking
  rather than a filter, because when nothing else was found a file somebody can
  watch beats a fortnight of "searching"; the choice is logged when it is made.
  A dual-audio release is not a dub: it carries the original track too.
- FR-A4 Nyaa is polled via its RSS search feed with a query built from the
  show's titles and episode number. Results are parsed with the same filename
  parser used for the library. Candidates whose parsed title/episode do not
  match are discarded. **Several forms of the query are asked, because a
  release group names a show by neither the whole catalogue title nor the same
  language**: the full titles, the episode number written the Western way
  (`S01E07`), a later season's marker written the three ways groups write it
  (a numbered sequel's bare trailing number counts as that marker, FR-L2:
  *Dagashi Kashi 2* is asked for as `Dagashi Kashi S2` and its `S2` releases
  are its own season, not rejected as season 1; a release whose name carries
  two season marks that disagree, `S04E11` beside `2nd Season`, is rejected as
  "names two seasons (4 and 2)", since which season it holds cannot be known),
  the head of a subtitled title, the bare title, and up to two of the show's
  other names — each of them also **with its symbols taken out**
  (`Yarichin☆Bitch-bu` → `Yarichin Bitch-bu`, `Love Live! Superstar!!` → `Love
  Live Superstar`), since Nyaa matches whole words and a star glues two of them
  together. A **film, or a one-episode OVA/ONA, is asked for by name with no
  episode number at all** and accepted as that entry's only episode (owner,
  2026-09-14): three films sat unfetched for a day because Arc was asking for
  "- 01" of them. Such a release has to **say** it is a film or a one-off, and
  to name at least as much of the title as the catalogue does: a whole-series
  Blu-ray pack names neither an episode nor a film, and *Kizumonogatari* is
  three films with one name. A whole-season batch is still never picked,
  whatever form found it, and where a release cannot be told from a series pack
  by anything in its name Arc leaves the episode unfetched and says so — a
  missing file is visible and fixable, the wrong film plays as though it were
  right. **Some groups never restart the count on a sequel** (owner,
  2026-09-17): where the catalogue's own `PREQUEL` chain adds up to a number
  Arc can be sure of — every prequel cached, **every one of them finished
  airing** (an airing season's episode count is an announcement, and one short
  puts the absolute number inside that season's own run), every episode count
  published, films and OVAs skipped because groups do not count them — a later
  season is also asked for by its **absolute** number (`Jujutsu Kaisen - 25`
  for episode 1 of a second season that follows 24), and a release carrying
  that number is accepted as that episode. Only ever above the prequel's own total, only from
  a release that names no season at all, and never while an explicitly
  season-marked release for the same episode came back in the same search: a
  group that wrote `S2` has already answered the question the arithmetic is
  asking. An entry whose chain Arc cannot add up keeps exactly the behaviour it
  had before, because an offset that is inferred rather than read is the wrong
  file rather than a missing one. The absolute *query* is only asked where the
  show has a short name to ask it under — a sequel whose title names an arc
  rather than a season has none, and nine words followed by a running number is
  a form nobody writes — though a release like that is still accepted if one of
  the other forms finds it. **A finished show whose forms find too little is
  asked again by release group** (owner, 2026-09-18). The feed answers the
  newest 75 matches of a query and **cannot be paged** — `p=`, `s=` and `o=`
  are ignored by the RSS endpoint, verified against the live feed — so for an
  old show whose franchise kept going those 75 results *are* the franchise:
  *Kimetsu no Yaiba* episode 10 returned 91 results across seven forms with not
  one season-one single among them. Since Nyaa matches whole words, the way to
  reach what is behind them is a **narrower** query: `Kimetsu no Yaiba - 10
  HorribleSubs` returns the 2019 uploads. So where the ordinary forms have left
  fewer than **three** acceptable candidates, a finished show's top three forms
  — the romaji `- NN`, the english `- NN` and the romaji `SxxEyy` — are asked
  again with a group's name appended, the admin's preferred groups first and
  then a short built-in list of the groups that have covered nearly every
  simulcast. It stops as soon as there are three to compare, which is what
  FR-A3's rules need, and a per-episode ceiling of twenty requests bounds the
  worst case. A show that is still airing asks none of them — its newest
  episode is inside the newest 75 — and none of this changes which releases are
  acceptable: a narrowed form's results are merged, filtered and ranked by
  exactly the same rules.
  **A finished show with nothing but batches is fetched from one, file by
  file** (owner, 2026-09-18). "Never fetch whole seasons" is a statement about
  *bytes*, not about torrents, and for a show that finished airing years ago
  the only seeded releases are often batches: *Kimetsu no Yaiba* episode 10
  came back under seven title forms and six group-narrowed ones with no
  season-one single among them and several complete-season packs. So where a
  **finished** show's search ends with **no acceptable single at all** — or
  with a single a pack far outseeds (below) — Arc may take a batch that covers
  the wanted episode, and it downloads **only that episode's file**. The pack has to be **asked for by name**: every query form
  above carries the episode number and no batch release name carries one, so a
  numbered search never returns a pack at all (16 results and none for *One
  Week Friends* episode 3, 13 and none for *Chivalry of a Failed Knight*, 10
  and none for *Dagashi Kashi 2*). Up to three more queries are made, with no
  number on any of them — the title bare, and the title with the word batch in
  the two languages — asked where no single was found and, with
  `batch_prefer_ratio` above 0, beside the singles too (below; a show's sibling
  searches share them through the ten-minute cache), and they are the last
  requests the search makes, inside
  the same per-episode ceiling as every other form, with those last three
  **reserved**: the search by release group stops three short of the ceiling
  so that a show with many ways of writing its title still gets to ask for a
  pack, which is the show likeliest to have nothing else. The release's `.torrent` is fetched from Nyaa first, so the
  client is handed a torrent whose contents are already known; it is added
  **stopped**, every file is set to priority 0, the identified wanted files are
  set to priority 1, the selection is read back and verified, and only then is
  the torrent started. **No unwanted file is downloaded** — pieces straddling a
  file boundary are the only overlap, and they are never written as a file —
  and there is no window in which more could be, which is why the file is added
  rather than the magnet. A batch's file is identified by the same filename
  parser the library uses, with the release name carrying the show's identity
  and the file's own name only having to carry a number; creditless openings,
  extras and samples map to nothing and stay at priority 0. **Where the wanted
  episode's file cannot be identified — no file claims it, or two do — the
  batch is not added at all**: it is removed from the client before it has
  fetched anything, Arc *remembers* that it could not be read so the same pack
  is not fetched and read again every six hours, and the episode keeps FR-A6's
  ordinary retry and ends "unavailable · only batch releases, and their files
  could not be identified" — because a missing file is visible and fixable and
  the wrong episode plays as though it were right. **A person may pick the
  file instead** (M21, owner 2026-11-03, moved from M17): when a search
  chooses nothing and at least one pack was refused for this reason — no
  file claims the wanted episode, or several do; a pack refused for holding
  too many files never qualifies — the best such pack is kept in the torrent client
  **stopped, with nothing selected** (not one byte fetched), and the episode
  reads "unavailable · the pack's files need a person's pick (Review)". The
  Review page lists the pack's video files with the parser's reading of each
  (no LLM suggestion is shown or applied); **This is episode N** selects that
  one file for the wanted episode, the pack downloads it like any pack file,
  and the landed file is linked as confirmed — never by a guess. **Dismiss**
  forgets the pack as unreadable, exactly as without a pick, and FR-A6's
  daily retry goes on. A pick on an episode nobody wants any more, or a second
  pick, is refused; a pick left waiting **D** days is dismissed on its own,
  and so is one whose pack has been removed from the torrent client, one on
  an episode nobody wants any more, and one whose episode is already coming
  from another release. A pick is fetching, so it waits like any fetch while
  acquisition is paused or held for disk space. While a
  pick waits, Arc still looks for a release once a day; it opens no second
  pick for the episode. Every other refused pack is forgotten as before. One batch serves several
  wants: the other episodes somebody is waiting for that the release's own name
  says it holds are selected in the same breath, a later episode of the same
  show enables another file in the *same* torrent with no new search, and a
  want withdrawn sets its file back to priority 0. An episode that was only
  riding along and turns out not to be in the pack is left to its own search —
  it is *the* wanted episode's file that has to be identifiable, not everyone
  else's. An **airing** show takes none of this — its own week's release is
  inside the newest 75 results — and a film or one-episode entry takes none of
  it either. The whole exception is behind one admin switch, `batch_fallback`
  (FR-D2, default on), which stops both halves: no new pack is taken and no
  further file is enabled in one Arc already has, while a pack already
  downloading finishes the episodes it was taken for.
  **A batch well seeded beyond the single** (owner 2026-10-20). *Iruma-kun 3*
  (finished, 2022) had singles with about 12 seeders that took 39 to 126
  minutes each, beside a SubsPlease season pack with 76. So on a finished show,
  once the ordinary pick has chosen a single, a pack that covers the episode is
  taken **instead** when Nyaa lists at least `batch_prefer_ratio` (FR-D2,
  default 3, 0 = never) times the chosen single's seeders **and** at least 4 of
  its own. Never a dubbed pack over a subbed single (FR-A3), only at the
  preferred or fallback resolution as configured, and for an episode
  wanted only by a trip not below `trip_pack_min_seeders`. It is taken file by
  file exactly as above — only the wanted files are selected, verified, then
  started — and the candidates are tried in their ranking's order. A pack that
  cannot be read, is refused or cannot be added leaves the single to be taken
  in the same search (a pack whose name gives no range and whose files do not
  hold the episode is removed without being remembered as unreadable: it may
  serve another episode), and a pack that a sibling episode's search took in
  the meantime is attached to instead. Where every single was already tried
  the no-single exception above still applies only if no single was
  acceptable at all. The pack Arc already holds and the
  remembered release (FR-A6) still come first, before any query.
  `batch_fallback` off turns this off too.
  **A trip on a finished show prefers a pack** (FR-A12, owner 2026-10-05):
  when the episode being searched is wanted only by trips, the show has
  finished airing, `batch_fallback` is on and at least `TRIP_BATCH_MIN` (4)
  of the show's trip-only episodes are still to be fetched (and at least two
  of them can be taken along — one file is a single's job), the three batch
  queries are asked **first** rather than last, and a pack is taken there and
  then if it holds at least `min(4, the trip episodes this search may take
  along)` of them: by the range its name gives, or — for a pack whose name
  gives none — by its file list. A pack that holds too few is kept stopped
  for the same search's ordinary fallback (added once, never deleted and
  added again) and removed before it fetches anything if that does not take
  it; what such a pack was found to hold is remembered for the show's other
  trip searches, so the siblings do not read it again; and a pack whose name
  gives no range is never remembered as unreadable merely for not holding
  one episode. Otherwise the ordinary search follows, on the same pool and
  inside the same per-episode ceiling — the three are not asked again and no
  longer need reserving. Trip searches of one show take the pack in turn, and
  every pack take re-checks under lock that the episodes it takes along are
  still free, so two searches running at once never claim one episode. Every rule above still holds: only the wanted files are
  selected, the other trip episodes ride along in the same breath, and their
  own searches attach to the pack with no request at all. An airing show, a
  search for an episode somebody wants for streaming, and the switch off
  search exactly as before.
  **Only a well-seeded pack is preferred** (owner incident 2026-10-06: the
  first real trip took a 16 GB pack Nyaa listed with 4 seeders and sat at 0 %
  while well-seeded singles existed). A pack is offered to the trip only if
  Nyaa lists at least `trip_pack_min_seeders` seeders for it (FR-D2, default
  10) **and** the best acceptable single by FR-A3's ranking does not have 3×
  its seeders or more; to know that single, the title forms are asked right
  after the pack forms (once — they are not asked again). Resolution is not
  compared: a 720p pack is fine for a trip. Otherwise the search continues
  exactly as if no pack had covered enough — singles by FR-A3, and FR-A11's
  ordinary batch fallback when no acceptable single exists at all or a pack
  far outseeds the single (above).
  FR-A3's own seeder floor is unchanged. **A trip pack that stalls** (FR-A6)
  having handed nothing to the library is deleted with its files like any
  other, its claims are released, and its **trip-only** episodes go straight
  back to `wanted` with a search at the trip's priority instead of waiting for
  the daily retry; the pack's `torrents` row stays as the `stalled` record, so
  that hash is neither attached to nor taken again and the retry takes
  singles. **Since 2026-10-20 this holds for every pack** (FR-A6): episodes
  wanted for streaming go straight back to `wanted` too, at their last search's
  priority, because the pack may have been preferred to a single that is still
  seeded — except a pack chosen by hand (FR-A13), whose non-trip episodes keep
  "the release you chose stalled".
  **A trip-only episode takes no thin pack by any route**: it does not attach
  to a pack Arc already holds whose recorded seeders are below the floor (or
  unknown) or that is stopped before finishing (so a trip cancelled and asked
  for again takes singles rather than the same dead pack), and FR-A11's
  fallback refuses such a pack too — with no acceptable single and only thin
  packs, the episode takes FR-A6's retry and, at the fortnight, is flagged
  `unavailable` with "only a thinly seeded pack". Searches for streaming keep
  FR-A11 unchanged.
- FR-A5 Chosen magnets are added to qBittorrent with a per-episode category
  and save path; the server polls completion and hands the file to the
  library pipeline. **Every streaming single is added sequentially, first and
  last pieces first** (M20 T6, owner Q15 2026-10-13), so any download can be
  played while it runs (FR-P8); a trip-only single keeps the ordinary order
  (FR-A12). A single already downloading when somebody presses play on it is
  switched to sequential and moved to the top of the client's queue (the
  `qbit_sequential` job reads the client's flags first and toggles only what
  is off).
- FR-A6 If no acceptable release exists yet, retry on a backoff schedule
  (every 30 min on air day, then every 6 h). After 14 days flag the episode
  "unavailable"; while someone still wants it, retry once a day (cheap: a
  few RSS requests) and stop only when the want goes away. If a downloaded
  file turns out not to be the episode (ignored in review), the episode is
  flagged unavailable the same way. A download that makes no progress is
  given up on and rejoins the same schedule: a torrent still asking for its
  metadata after `STALL_METADATA_MINUTES` (default 60), or one that has
  fetched nothing — or that the tracker says has no swarm left — after
  `STALL_NO_BYTES_HOURS` (default 6), is removed from the client with its
  files and the episode is flagged unavailable ("no metadata after 60
  minutes", "no bytes after 6 hours", "no seeders after 6 hours"). Both
  thresholds count **time the client spent downloading it**, not time since
  Arc asked for it: a torrent waiting its turn behind the download limit has
  not failed at anything. A release Arc has already tried is never chosen
  again, and a release with no seeders is never chosen at all. Torrents
  stopped by hand, and torrents queued behind the client's own download
  limit, are never touched by this. **A pack that stalls** (FR-A11) is the
  exception to "unavailable" (owner 2026-10-20): its episodes still waiting go
  straight back to `wanted` with a search at once, and since its hash is
  barred that search takes a single where one exists — a pack may now have
  been preferred to a seeded single (FR-A4). That holds also for a pack that
  already gave the library a file: whether it did decides only whether the
  pack is stopped (its delivered file kept) or deleted with its files, and the
  episodes still pending gain nothing from waiting a day either way. A pack
  chosen by hand (FR-A13) keeps "the release you chose stalled" for its
  episodes that are not trip-only, as a manual single does. **The remembered
  release goes first**
  (M20 T9): an episode whose files retention deleted is fetched again from the
  same release, re-added to the client before any search, with no Nyaa
  request at all (FR-T3) — after a pack Arc already holds has been asked
  whether it can serve the episode (FR-A11), so no bytes are fetched twice. A
  re-fetch that has fetched **nothing** — no metadata, no bytes, or a swarm the
  tracker says is empty — is given up on after `REFETCH_DEAD_MINUTES` (15) of
  download time rather than 60 minutes or 6 hours; one with any progress keeps
  the first-fetch thresholds. **Any** stall of a re-fetch is removed with its
  files like any stall and followed at once by a search for another release
  at the same priority — the episode goes back to "wanted", not
  "unavailable". The dead release is never chosen again, as above. A first
  fetch keeps the rules above.
- FR-A7 Users can see the acquisition status of each episode on the show page
  (wanted, searching, downloading with %, preparing, ready, unavailable).
  While Arc is still looking, the row also says **what the last search did**
  (owner, 2026-09-14): how many query forms it asked, how many releases came
  back before the filter, and when the next attempt runs — "Searching · 6
  forms, 0 results · next try 23:26", in the viewer's own timezone. A row that
  says only "searching" for six hours says nothing, and the pair of numbers is
  what separates a query that matches nothing from a filter that keeps nothing.
  An unavailable row keeps its reason instead. An episode being served out of a
  pack (FR-A11) shows **its own file's** percentage, never the pack's, and the
  row says `from a batch` after the group and the resolution — which are the
  pack's and are true of twenty-six episodes, so without the phrase they read
  as a release of this one. An episode whose live download has few seeders
  says so on the row, with a Pin action (FR-A16). A downloading episode that
  can already be played from its download (FR-P8) reads **"downloading 43 % ·
  playable"** (M20 T6).
- FR-A8 **Retired 2026-11-03 (owner), folded into FR-A14 in M21.** A sample
  of episode 1 is a click on episode 1: any aired episode is now demandable
  from the show page (FR-A14), so the "Try episode 1" button goes and
  `POST /api/anime/{id}/sample` answers 410. Sample wants already live end as
  any want does (FR-T2, FR-W4); the column and the code that reads them are
  deleted once none remain. Until M21: a user could ask for the first
  episode of any show as a sample from the show page, without changing their
  list or MAL; only that one episode was fetched, it followed the same
  states, D-day drop and retention as any want, and watching it to
  completion added a show not on the list as Watching (FR-S4).
- FR-A9 A list entry created by a MyAnimeList import generates no acquisition
  wants until the user has touched the show in Arc (status, progress, score,
  Play, or a MAL-log revert); a show that is currently airing is the
  exception and keeps fetching. Activation never expires. **Pressing play on
  a not-ready episode** (a demand, FR-A14) does not by itself activate a
  dormant entry — it fetches that one episode, as "Try episode 1" (FR-A8)
  did until M21; playing the episode is a touch like any play, **except in
  rewatch mode** (FR-W7), which never activates an entry. **A trip (FR-A12)
  is not a touch either**: it fetches its own
  episodes and leaves the entry dormant. **Pressing Next season** on the
  end-of-episode overlay (FR-S5 item 3) is a touch that activates a
  watching or planned entry (and adds an absent sequel to the list as
  Watching); an entry in any other status is not written to at all. **During
  a rewatch pass** (FR-W7, M21) the press carries the rewatch on to the
  sequel when the sequel's entry has progress above 0 or is completed, and
  then writes nothing; otherwise it is the ordinary press above (normal mode,
  an absent sequel added as Watching).
- FR-A10 At most K shows per user fetch at once (default 5; 0 = unlimited):
  shows already fetching keep their slot, free slots go to currently airing
  shows first and then to the most recently updated entries, and the rest wait
  visibly on their show page. A show holds no slot once its wanted episodes
  have arrived, or once Arc has given up on finding them (FR-A6). A show
  wanted only through a walk or a rewatch pass (FR-A1, FR-W7; M21) takes a
  slot exactly like a listed one, its recency being the later of the walk's
  last move and the pass's start. **A trip (FR-A12) never counts**
  (owner, 2026-10-05):
  its episodes hold no slot and are never refused one, and an episode wanted
  only by a trip does not stop a show's own window from waiting for a slot.
  **A demanded episode (FR-A14) never counts either and is never refused by
  K** (its own limit is `demand_max_open`): it is fetched while its show
  waits for a slot, holds none,
  and the show goes on waiting for the rest of its window. **Nor does FR-A1's
  halfway prefetch** (M20): the extra episode never makes a show hungry for a
  slot or an occupant of one, and is fetched even while the show waits, so the
  show a user is watching right now keeps its next episode when K is full.
  **Nor does a kept episode (FR-A17, M22)**: like a demand it holds no slot,
  is never refused one (its own limit is `keep_max_open`), and is fetched
  while its show waits. So a trip, the halfway prefetch, a demanded episode
  and a kept episode do not count toward K.
- FR-A11 A batch taken under FR-A4's exception — or preferred on seeders
  (FR-A4), or preferred for a trip (FR-A4's trip amendment, FR-A12) — is held
  as **one** torrent
  record with no episode of its own and one file record per file, each carrying
  the episode it holds, whether Arc asked for it, and its own progress. An
  episode is complete when **its file** is; the torrent is complete when every
  wanted file is, at which point it is **stopped and kept** so that a later
  episode of the same show can be served from it, and **deleted with its
  files** only when nothing it holds can be wanted again (every list entry for
  the show completed, dropped or gone — an on-hold entry keeps the pack stopped)
  or when retention has removed the last of them. A pack Arc gives up on while
  it is holding a file the library already has is **stopped, not deleted**: that
  file is an episode somebody may be watching, and those bytes are retention's
  to remove per episode. Retention deletes a batch-backed episode's **file**, never the
  torrent; the bytes an episode is charged with are its own file's, and the
  size Arc reserves or reports for a batch is the sum of its **wanted** files.
  **A file the client calls complete but that is absent or empty on disk is
  not complete** (owner incident 2026-10-29): Arc asks the client to recheck
  the pack and fetch it again, whether the client still reports it fine or
  has put the pack in an error state, starts a pack left stopped while a
  wanted file is still to fetch, and sibling searches of one trip wait
  for each other rather than adding the same pack at once. A pack **waiting
  for a person's pick** (FR-A4, M21) is held stopped with nothing selected:
  it costs no bytes and is not deleted while the pick is pending. Bytes a
  pack leaves behind that no episode claims any more are FR-T1's **leftover
  sweep** (M21).
- FR-A12 **Trips** (M19, owner 2026-10-05). "Prepare for a trip" on a show:
  the next X **aired** episodes after the user's progress (FR-W5's boundary),
  made into small offline copies (FR-P6) for a device to keep. X is chosen by
  the user, 1..`trip_max_episodes` (default and most 50); fewer are taken
  when fewer have aired, and the trip says how many it took. **Any number of
  active trips per user, at most one per show** (owner, 2026-10-28; one per
  user before): the device's free space is the only other limit, and it is
  the user's call. That room is shared by every trip, so the show page's fit
  check counts what the user's other active trips still have to bring, each
  episode at the server's own estimate of a copy (the median size of its
  recent copies made with the current settings). Refused while this show already has an active trip of the user's, while
  acquisition is held for disk space (FR-T6), for a count outside the range,
  and when nothing has aired after the user's progress.
  The trip's episodes are wanted like any other episode (FR-A2 merges them
  with everybody's wants) and their searches start at once, just behind the
  window's own; a torrent taken only for a trip goes to the bottom of the
  torrent client's queue, and goes back to the top once somebody wants one
  of its episodes for streaming. On a **finished** show a trip of four or more
  episodes is fetched as **one pack** with only its episodes' files selected
  rather than as a dozen singles (FR-A4's trip amendment, FR-A11). A trip is not a list change: it activates no
  dormant entry (FR-A9), holds no slot (FR-A10), touches no list entry, and
  can cause no MyAnimeList write. An episode a trip wants **and** some user
  wants for streaming (a window, or a demand) is prepared both ways: the
  HLS rendition and the small copy. An episode wanted **only** by trips is
  *trip-only*: the server makes the small copy and **never an HLS rendition**
  (FR-P1); it never becomes `ready` and is never streamable. Its **source is
  deleted as soon as the copy is made and checked** (owner, 2026-10-05) — a
  single's torrent removed with its files, a pack's file given back under
  FR-A11's rule — and the episode returns to `not_wanted` holding only the
  copy, which waits for the device; it is not fetched again while that copy
  stands (if the copy is lost, it is fetched again for the trip). If a user
  later wants it for streaming it is fetched again by the ordinary path; if that want arrives while the source is still here, the
  episode is simply prepared for streaming as well. **Cancelling** a trip
  undoes it at once: episodes still being looked for are released, a
  download in flight is stopped (a single removed with its partial files, a
  pack's file given back), bytes and copies already made for trip-only
  episodes — and a file that arrives after the cancel — are deleted without
  FR-T1's grace rather than prepared, and a `ready` episode is left to
  ordinary retention; a show's own wants (its window, even while it waits for
  a slot) are untouched by a trip starting or ending; episodes another user still wants are untouched, and an
  episode already delivered to the device stays the device's. **Delivery**
  (M19 T4): when the device has the whole copy it confirms it, and Arc
  records the episode as delivered — repeats change nothing; **a confirmation
  means "verified on this device"** (owner, 2026-10-30): the server publishes
  each copy's SHA-256 (FR-P6), the device checks the bytes it holds against
  it and sends the hash and the size with the confirmation, and a
  confirmation of the small copy whose hash or size is not the copy's is
  refused (one for a full-size file the device kept instead is not compared;
  nothing
  changes; the device downloads the copy again) — a device from before this
  rule, or a copy made before it (no hash), is taken on the length as
  before; a confirmation
  naming a different copy than the one the server now offers (the device
  finished a copy that has since been re-made) leaves the episode waiting
  for the new copy, which the device then fetches and confirms (owner,
  2026-10-28); a confirmation arriving after the
  episode expired on an ended trip, or after a cancel, is recorded but
  gives no right to fetch the copy again. **The device's copy does change
  what the user's window wants** (FR-A1's device skip, M20, owner
  2026-10-13, reversing 2026-10-06): a delivered episode the device has not
  released is left out of the user's window and is not fetched or prepared
  for streaming on its account; pressing play on it on another device fetches
  it on demand (FR-A14). The device saying it deleted its copy (released)
  brings the episode back into the window. The device may ask for a
  delivered or expired episode **again** while the trip is active, which puts
  it back in the trip and fetches or re-makes the copy by the ordinary paths.
  **A copy re-made with new encode settings replaces the one the device
  holds** (owner, 2026-10-28): an admin's `remake-copies` puts every episode
  of an active trip whose copy was made with other settings (FR-P6: codec,
  height, quality or audio bitrate) back in the trip — fetched again or
  re-made from the source still here — and with it the same episode in any
  other user's active trip; each such episode gets a fresh `trip_copy_days`
  from that moment. The device, seeing a different copy offered for an
  episode it holds, **drops its copy first** and then downloads the new one
  (about 250 MB at 1080p), so a swap interrupted by going offline leaves no
  copy until the device is back online — swaps are meant to run while
  online, with the new file ready on the server; any change of copy does
  this, a re-make with the same settings included. Left alone: an episode
  the device already let go of (released, e.g. deleted once watched), one
  its user has watched, one cancelled or expired, and — until the command is
  run again — a copy a device is downloading at that moment. Because a
  copy a device confirmed before 2026-10-30 was deleted from the server an
  hour later and left no record of how it was made, the operator may name the
  time the settings changed, and episodes delivered before it are fetched
  again too.
  **A trip's copies can be redone from a freshly fetched source** (owner,
  2026-10-29): an admin's `redo-copies` names the trip and either episode
  numbers or "every failed copy"; each such episode loses its copy and its
  source (a pack's file given back), goes back in the trip if it had been
  delivered, and is fetched and copied again — left alone are episodes the
  device let go of, watched, cancelled or expired ones, and one being
  encoded at that moment. FR-P6's single automatic retry after a broken
  source is the same redo. A trip-only episode's copy can be fetched only by a user whose trip holds
  it (waiting or delivered; anybody else is told it does not exist), and
  opening it in the player is answered "offline only" for that user. Copies
  the device does not collect **expire** `trip_copy_days` (default 14) after
  they were made (a download still running at that moment stops, by
  design), and an episode whose copy was never made expires at the
  trip's deadline (14 days after the trip was made). **A trip is held until
  its deadline** (2026-10-30, the orchestrator's call under the owner's "a
  held copy is never lost mid-trip"; it ended at the confirmation of its last
  episode before, and one switch in the server puts that back): once nothing
  of it is waiting it still stays active — every episode shows as delivered,
  the device may ask for any of them again, and the server keeps their copies
  — and the hourly check ends it after its deadline, **finished** when every
  episode was delivered, else **expired**; the user may cancel it any time.
  **A trip ends as soon as its last episode has been watched** (owner,
  2026-10-31): once its user has watched every episode of it — on the
  device or online, delivered or still waiting — it ends **finished** within
  moments of that last completion, whatever its deadline, and an episode it
  was still waiting for stops being waited for. "Watched" means watched in
  Arc: progress that exists only on MyAnimeList does not count, and such a
  trip ends at its deadline. The end is final: a mistaken "mark watched" of
  the last episode ends the trip (what it was still waiting for is no longer
  fetched, its copies go) and un-marking it afterwards does not reopen it,
  though an un-mark before the server has looked keeps the trip.
  **Starting the next trip on the show ends one with nothing left waiting**
  — or one its user has watched all of — (finished, its copies let go an
  hour later); one still waiting for an episode is refused as before. **The server keeps a trip's
  small copy until the episode is watched or the trip ends** (owner,
  2026-10-30, after a confirmed copy was lost on the iPad and the server had
  already deleted its own an hour after the confirmation): the full-size
  source still goes as soon as the copy is made, but the copy stays while
  the trip is active and its user has not watched the episode — released by
  the device or not — and goes once the episode is watched (within the hour)
  or the trip has finished, been cancelled or expired (at least an hour after
  the latest confirmation). Watched means watched **in Arc**: a user whose
  progress is only recorded on MyAnimeList keeps the copies until the trip
  ends. That costs about 260 MB per delivered episode (1080p HEVC copies
  measure about 254–260 MB per 24 minutes) for the trip's lifetime, and
  retention neither deletes such a copy as idle nor takes it with its
  episode's other files (the source and rendition still go by their own
  rules, and a held copy never keeps its source on the disk). **A device
  that lost a delivered copy gets it again**: when the trip's own device
  reports what it holds (FR-A15) in the per-episode form — which it sends
  only once no "I deleted it" of its own is still on its way — and a
  delivered episode it has not said it deleted is missing from the report,
  the episode goes back in the trip and the device fetches the same copy
  again, or — if the copy is gone — it is fetched and copied again; not for
  an episode its user has watched, a trip that has ended, a trip that records
  no device, a confirmation less than five minutes old, or a report at its
  500-episode cap. **A trip downloads to the device
  that started it** (owner, 2026-10-30): the trip records that device, and
  only it downloads the copies, confirms them and says it deleted them; the
  user's other devices see the trip but do not fetch it, and a confirmation,
  release or "again" from another device is refused (so devices never fight
  over one trip's copies). Cancelling stays the user's, from any device. A
  trip made before this rule records no device and is claimed by the first
  device that confirms one of its copies or asks for one again — the one-way
  path for trips already running; a copy another device fetched before the
  claim stays on it and plays there; one it had not finished is not
  restarted for the trip, but a download already queued or stopped by the
  device may still finish there (its confirmation is then refused) unless
  the viewer deletes it. The operator can assign a trip to a device, or re-home it
  (`trip-device`): a device whose storage was reset gets a new id, and its
  trips need re-homing. **An episode wanted both by a trip and by the
  user's window (or anybody's) is not trip-only**: it keeps its source and
  gets its full HLS rendition for normal viewing as well as the small copy;
  only an episode wanted by trips alone loses its source when the copy is
  made (owner, 2026-10-06). A copy still being downloaded by a device (fetched
  in the last ten minutes) is not deleted under it, for at most six hours
  after the last confirmation. Nothing in delivery or expiry touches
  a list entry or MyAnimeList.
- FR-A13 **Manual release choice** (owner, 2026-10-06). Every account may
  choose or change the release an episode — or one of their
  active trips — downloads from. The show page's episode row offers **Change
  release…** for an episode the user already wants (any live want of theirs,
  or their trip) that has not arrived yet; the trip panel offers **Choose
  pack…**. Both open a sheet: what is downloading now, Arc's own candidates
  for it from Nyaa (searched on demand with the same forms and request budget
  as the automatic search, packs included; at most once a minute per person
  per episode or trip) — name, resolution, size, seeders, single or pack and
  which of the user's wanted episodes it would serve, with the reason Arc
  would not take it where it would not (wrong season, no seeders, a thinly
  seeded pack for a trip, a release Arc already tried) — and a box to paste a
  magnet link or a Nyaa page / `.torrent` link (nyaa.si and Arc's configured
  Nyaa host only; anything else is refused in a sentence). The chosen release
  **replaces** the running one: a single being downloaded is removed with its
  partial files, a pack's file is given back (FR-A11's rule decides the pack).
  A pack is taken file by file (FR-A11): only files of episodes the user wants
  are ever selected, the selection is verified before a byte moves, and a pack
  with no file for the episode (for a trip: for any of its pending episodes)
  is refused and removed before it fetched anything. A pasted magnet is only
  accepted when Nyaa lists it for that episode (a magnet carries no file list),
  and a pasted name that is not one numbered episode is always taken file by
  file, and a pasted torrent whose name is not this show is refused. For a
  trip, the episodes the chosen pack does not hold keep what they had; the
  episodes it does hold are switched to it even when another user's download
  of the same episode was nearly done (the episode has one download, and the
  trip's owner chose this one). Listing is limited to one search at a time and
  three a minute per person (and two at once on the server); a request over
  the limit is told to wait. Refused while acquisition is paused or held for disk space (FR-T6), for
  a pack while packs are switched off, for a release Arc already tried, and
  while Arc is choosing for that episode at that moment. A manual choice is
  marked; nothing automatic replaces it on its own, the stall rule still
  applies to it, and an episode whose chosen release stalled is told "the
  release you chose stalled". Every choice is logged with the user, the
  episode or trip and the info hash. Nothing here touches a list entry or
  MyAnimeList.
- FR-A14 **Play on demand** (M20, owner 2026-10-13; **rewritten for M21**,
  owner 2026-11-03: "every episode on every show is playable when clicked
  on, the episode goes into download and the video starts playing").
  Pressing play on **any aired episode of any show** that is not ready asks
  the server to fetch it now, at the top of the search queue — whatever the
  user's list status, progress, dormancy (FR-A9), slot cap (FR-A10) or what
  a device of theirs holds. One click is one demand and opens the player: a
  single plays while it downloads (FR-P8); an episode served from a season
  pack (FR-A11) cannot, and the player says "Downloading 43 %, plays when the
  file is complete". A demand on an episode that is already ready does
  nothing and counts for nothing. An episode that has **not aired** is
  refused ("This episode hasn't aired yet.", `not_aired`).
  **The cap** (M21): a user has at most `demand_max_open` demands open at
  once (default 3, 0..20, 0 = no cap; FR-D2). A demand is *open* while it is
  live and the user has not finished the episode since last pressing play on
  it. Pressing play again on an episode already demanded restamps it and
  never counts twice; a click on a new episode beyond the cap is refused
  (`demand_cap`) with "You already have 3 episodes on request. Finish or
  cancel one first." and the list of the open demands, each
  linking to its episode. The count is taken under the same lock as the
  write, so two clicks at once cannot both take the last place.
  **Lifetime** (M21): a demanded episode is wanted unconditionally — never
  shelved or cancelled for list status or progress (not when the show leaves
  watching/planned, not when the user's progress passes it, not at N = 0,
  not because a device holds it, not while the show waits for a slot) — and
  ends only when (a) the user **finishes** it in the current pass (a
  completion after the press; the want is then deleted rather than shelved,
  so FR-T1's watched grace applies), (b) it has been **untouched for D days**
  (FR-T2: neither pressed again nor played; in any episode state, the
  download cancelled — only a new click revives it), or (c) the user
  **withdraws** it (M21, owner-accepted): the ✕ beside "Fetching on request"
  on the show page's row, or from the cap refusal's list; the episode then
  stays wanted only if something else wants it. A demanded trip episode is
  wanted for streaming as well (an HLS rendition, not only the trip's small
  copy). An episode with no release yet becomes `unavailable` with FR-A6's
  daily retry and reads "No release found yet; Arc looks again every day";
  its demand stays open, and counts toward the cap, until finished, stale or
  withdrawn. A download already in flight is moved to the top of the
  torrent client's queue. **Refused**, with a sentence and a code, for an
  un-aired episode (`not_aired`), beyond the cap (`demand_cap`), while
  acquisition is paused (`acquisition_paused`) and while it is held for disk
  space (`storage_held`, FR-T6) — the last two only for an episode that still
  has to be fetched. M20's refusal of a demand outside the user's window is
  retired with M21. While the episode is on its
  way, opening it in the player answers *pending* with its state, download
  percentage and seeders instead of "not found" — for **any** aired episode,
  demanded yet or not (the player then makes the demand once), and also when
  a device of the user holds its trip copy (the demand is the "watch it on
  the Mac" case, so *pending* outranks *offline only*). Only an unknown or
  un-aired episode answers "not found". The player's next-episode reference
  says the next episode can be fetched whenever it has aired, is not ready
  and nothing on the page would refuse it. Nothing here touches a list entry
  or MyAnimeList. **What the user sees** (M20 T5, extended in M21): on the
  show page **every aired, not-ready episode's row** has a **Play** button
  (and the row is a target, like a ready one), with the hint "Arc fetches it
  now; it plays as it downloads, or when the file is complete for a season
  pack."; a demanded row reads "Fetching on request" with a ✕ to withdraw;
  an un-aired row is inert; when the server would refuse every click on the
  page (paused, held; at the cap, any row not already demanded), pressing Play shows the sentence in place
  and does not navigate. Home's Continue watching and Ready to watch
  tiles demand an episode that is not ready (its files deleted after
  watching, say) when no copy on the device plays it. The player demands the
  episode before loading it, and also when it opens on an episode that is
  on its way or that `/play` reports as not yet demanded (pressing play is
  the demand). While the episode is on its way the player shows the show and
  episode, a spinner and **"Searching"**, **"Downloading 43 %"** (with the
  release's seeders) or **"Preparing"**, plus the server's note for a pack,
  asks again every 3 seconds, and becomes the player the moment the episode
  streams; a pack-backed episode waiting for a person's file pick (FR-A4)
  links to Review instead. A refusal — not aired, at the cap, acquisition
  paused, storage held — shows the server's own sentence and **no spinner**:
  nothing was queued, so nothing is coming and nothing waits to retry; the
  cap refusal lists the open demands with links.
- FR-A15 **Device holdings** (M20, owner 2026-10-13). A device reports the
  episodes it holds as downloads the user has not watched, as a whole set
  that replaces what that device reported before; the device is named by a
  UUID it generates (a label, never a path). A report counts for **14 days**
  (owner Q12) and is renewed each time the device reports, so a wiped or lost
  device stops affecting the window on its own; each report also deletes the
  user's reports older than that. Since 2026-10-30 the report may carry, per
  episode, what the device holds of the copy — the ETag it downloaded, the
  size and the SHA-256 it computed — and a delivered trip episode missing
  from the trip's own device's report is put back in the trip (FR-A12); the
  old shape (episode ids only) is still accepted but never re-pends anything. At most **10 devices** per user are kept,
  the one that reported longest ago removed first (a small call, 2026-10-13:
  a browser that clears its storage mints a new device id). The server uses
  the set only for FR-A1's device skip, together with delivered trip copies
  (FR-A12). **A device
  may also send its download manager's event log** (owner, 2026-10-30; FR-S9
  item 10): up to 500 events and 256 KiB per report, kept for the operator
  to read (`arc.cli device-report`) and never acted on; the newest 20 reports
  per device and 10 devices per user are kept.
- FR-A16 **Seeder warning** (M20, owner 2026-10-13). An episode whose live
  download has fewer than `min_seeders_warn` seeders (default 3, 0..100;
  0 = never; FR-D2) says so on its show-page row: "Few seeders (2) — pin this
  show to keep it", with a **Pin** action that is FR-T8's "Keep files" for the
  viewer. A thin swarm is the one that may not be there to fetch the episode
  again once its files are deleted after watching (FR-T1, FR-T3). The count is
  Nyaa's on a first fetch and the tracker's once the torrent client has
  scraped one, on a first fetch and a re-fetch alike (owner Q16), for a single
  and for a pack. While Arc itself is seeding a finished episode, the
  tracker's count includes Arc, so a `ready` episode's figure may be one
  higher than the swarm that would serve a re-fetch. Once the
  show is pinned, the row keeps
  "Few seeders (2)" and drops the suggestion. A release Arc has decided
  against, or retention has evicted, warns about nothing.
- FR-A17 **Keep one episode for a device** (M22, owner 2026-12-25: "an
  option to download single episode without initiating a trip, just have a
  download button"). FR-S9's download button is on **every aired episode**,
  ready or not — the show page's row and the player's waiting view. On a
  ready episode it is FR-S9 as before and writes no want. On an aired episode
  that is **not ready**, a press is a **keep** — made only by its own
  explicit request, never by the request a device sends for a ready
  episode's copy, which the installed app also re-sends by itself: the server wants the episode
  for that user whatever their list status, progress, dormancy (FR-A9), slot
  cap (FR-A10: a kept episode holds no slot and is never refused one) or
  what a device of theirs holds (no device skip until the device has it),
  starts its search at the top of the queue (the demand's priority), moves a
  download already in flight to the top of the torrent client's queue, and
  prepares it for streaming as normal (FR-P1, FR-P7; the remux takes
  seconds). The device then asks for the small copy (FR-P6) and downloads it,
  exactly as for a ready episode. A keep is **not a trip** (FR-A12) and never
  takes the trip-only path that makes a copy instead of a rendition; it starts
  no live remux, because nobody is watching. **The cap:** a user has at most
  `keep_max_open` keeps open at once (default 5, 0..20, 0 = no cap; FR-D2),
  counted apart from `demand_max_open` (a demand and a keep on one episode
  coexist and each cap counts its own). Pressing again on an episode already
  kept never counts twice, starts no new search and restamps it at most once
  an hour; a press beyond the cap is refused
  (`keep_cap`) with a sentence and the list of the open keeps, each linking
  to its episode; the count is taken under the same lock as the write, so two
  presses at once cannot both take the last place. **Refused** too, with a
  sentence and a code, for an un-aired episode (`not_aired`), while
  acquisition is paused (`acquisition_paused`) and while it is held for disk
  space (`storage_held`, FR-T6) — the last two only for an episode that still
  has to be fetched. **Lifetime:** a keep is open until (a) a device of the
  user **reports holding** the episode (FR-A15) in a report made after the
  press — the keep then ends and the want is shelved with the reason
  `kept_on_device`, unless something else wants the episode, so the server's
  files follow FR-T1's G-day grace for a dropped want; (b) the user
  **finishes** the episode after the press (the want is deleted, as for a
  demand, and FR-T1's watched grace applies); (c) it has been **untouched for
  D days** (FR-T2: "touched" means pressed again — a device polling for the
  episode's state does not count; the download is cancelled). A keep that
  has met (a), (b) or (c) counts toward no cap even before the server tidies it
  up, and a press on it is a new keep; or (d) the user
  **withdraws** it ("Tap to stop waiting" on the button). **What the user
  sees:** the button on a not-ready episode reads "Arc is fetching this
  episode (43 %)" with the ring showing the download percentage, then
  "Preparing on the server" while the copy is made, then the ordinary
  download; the device asks again every 20 seconds while Arc is on screen and
  whenever it comes back on screen or online, and a closed and reopened app
  resumes waiting. Offline, the wait pauses for a connection and is never
  dropped. An un-aired row has no button. Nothing here touches a list entry
  or MyAnimeList. The cap of 5 was proposed to the owner on 2026-12-25 and
  not objected to.

### 4.3 Library indexing and matching
- FR-L1 The server watches the download directory and an optional "manual
  drop" directory; new video files create a MediaFile and a match job.
  **A file a tracked torrent is still downloading is never indexed** (owner
  incident 2026-10-06): anything under a single's episode directory while
  that download is live and incomplete, and anything under a pack's
  directory except the files Arc has recorded as complete. This is decided
  from Arc's own torrent records, not from the file — the client creates a
  selected file at full size before a byte has arrived. **A directory under
  the downloads' `batch/` that no pack record names is never indexed**
  (owner incident 2026-10-29): it is a pack the client holds before Arc has
  recorded it. Such files reach the
  library through the download's own hand-off when they finish; a review
  item an earlier scan made for one (pending, linked to nothing) is removed,
  with its model suggestion, when the scan meets it again. Playing while
  downloading (FR-P8) does not change this: its **pre-match gate** reads only
  the *name* qBittorrent reports for the in-flight file and **indexes
  nothing** — no MediaFile, no review item, no link (M20 T6).
- FR-L2 Filename parsing extracts group, title, season, episode, resolution,
  source, codec, and version (v2 etc.). Parser is deterministic
  (anitopy-style). **Season inference on the catalogue side** (owner incident,
  2026-10-06): a catalogue entry whose title ends in a bare number 2–9
  (*Mairimashita! Iruma-kun 2*, *Dagashi Kashi 2*) **and** that the catalogue
  marks as a sequel (a `PREQUEL` relation, episodic format) is season N of the
  title without the number, so `… S2 - 05` matches it exactly as it would match
  a title spelled `… Season 2`, at the same confidence. Without the `PREQUEL`
  the number stays part of the name (*Mob Psycho 100*, *Steins;Gate 0*), and a
  filename's own trailing number is never read as a season. **A name whose
  season marks disagree names no season** (owner incident, 2026-10-06:
  `… S04E11 … (Mairimashita! Iruma-kun 2nd Season, …)`): the parser reports
  the conflict and withholds the season, and such a file always goes to the
  match-review queue with the reason "names two seasons (4 and 2)", however
  sure the match looks (FR-L4). **A download's own file is linked with the
  prior only when its name agrees on the season** (2026-10-06): a file whose
  explicit season mark names a season other than the downloaded entry's (its
  title's mark or numbered-sequel reading, else 1) goes to review with "file
  names season 4, the download expected season 2"; no mark, or the same one,
  links as before.
- FR-L3 Matching resolves the parsed title against AniList (local cache first,
  then AniList search) and computes a confidence score. Files downloaded by
  Arc for a known episode start with a strong prior for that episode.
- FR-L4 Confidence ≥ high threshold → auto-link. Below it → the file goes to
  the **match-review queue** with the top candidates and is not played until
  a user confirms. The server must say when it is unsure instead of guessing.
  Auto-link additionally requires the title itself to match closely (exact
  normalised title, or similarity above a configurable floor) — a strong
  overall score built on a loose title is still a guess. Movie files match
  as episode 1 of a movie entry. **A file and its own prequel are not two
  shows** (owner incident, 2026-10-08): when the runner-up is the best
  candidate's direct prequel offered the *literal* reading of the number the
  best one offsets — 13 on a finished 12-episode season, beside episode 1 of
  its sequel — it is the absolute-numbering rule arguing with itself and does
  not count as ambiguity. If the prequel's count is unknown (still airing),
  only a download's own prior decides it. And a download's prior whose file
  carries exactly the absolute number (the prior's episode plus the episodes
  before its entry, the arithmetic that fetched it) and names no season is
  confirmed by it: the missing season is not held against it, and the reasons
  say "absolute numbering agrees with the download". With no prior and no such
  agreement the file goes to review as before. **An episode past a finished
  show's count never auto-links to that show** (2026-10-08): episode 13 of a
  finished 12-episode season does not exist, so it is shown for review but not
  linked; a sequel's offset reading that explains the number is the answer.
  **Stated exception: playing while downloading** (FR-P8, owner Q6
  2026-10-13). A file still downloading may be played before the match runs,
  but only when **its name pre-matches the downloaded episode at the
  auto-link threshold, with the download's prior** — the matcher's own steps
  over the in-flight name: not a creditless or batch name, no conflicting or
  disagreeing season mark, an episode number, both auto-link bars, the best
  candidate being this very episode, and a number in the name (if any) equal
  to it. Otherwise the episode plays only once its download finishes and the
  ordinary match has linked it. The ordinary match still runs on the finished
  file and alone links it; if it sends the file to review, the stream stops
  being served (the live directory is no longer kept).
- FR-L5 For unsure cases an LLM may be asked to propose the most likely
  candidate with a one-line reason; the proposal is shown in the review
  queue, never auto-applied.
- FR-L6 Review UI: confirm a candidate, search for a different title, set
  episode number manually, or mark as "not anime / ignore".

### 4.4 Playback preparation
- FR-P1 As soon as a MediaFile is matched to an episode, it is prepared for
  streaming. **By default it is remuxed** (M20, owner 2026-10-13): the
  source's H.264 video is copied as it is, the audio is copied when it is
  already AAC and converted to stereo AAC otherwise, the chosen subtitle track
  becomes a **WebVTT text track** (FR-P2), and the result is packaged as HLS
  (fMP4 segments, ~6 s) — about 20 seconds of one core for a 1080p episode.
  **Burn-in encoding is only the fallback** for a source that cannot be copied
  (FR-P7): it is fully transcoded to H.264 + AAC with the subtitle track
  burned into the picture, as every episode was before M20. The one exception
  to both is a **trip-only** episode (FR-A12): it gets the small offline copy
  (FR-P6) instead and never an HLS rendition.
- FR-P2 Subtitle track choice: prefer the first English (or configured
  language) text track; fall back to no subtitles and flag the episode.
  For a remuxed rendition the chosen track is converted to **WebVTT**: the
  ASS styling and positioning are lost (italics and top placement survive),
  and sign, song, karaoke and typesetting events are dropped, so only the
  dialogue is shown. A track with no dialogue left after that leaves the
  rendition without subtitles, and the episode is flagged as for a source
  with none.
  Audio track choice: prefer Japanese (configurable); otherwise the
  **original** — any track that is not an English dub, the muxer's default
  track first; otherwise the muxer's default; and the first track only as a
  last resort (owner, 2026-09-18). A track with no language tag counts as
  "not English". Every choice below the first rule is noted on the job, naming
  the language and the rule that produced it, because the rendition is the
  only copy kept and a dub in it is only discoverable by ear.
- FR-P3 Preparation is scheduled to finish before the user is likely to ask:
  new downloads are prepared (remuxed, or transcoded as the fallback)
  immediately; the job queue prioritises
  episodes users are closest to reaching. **Small offline copies (FR-P6) come
  after every transcode** (M19, owner 2026-10-05): preparing an episode for
  streaming is what somebody is waiting on, a copy is for later. A copy asked
  for from a ready episode goes before a trip's, and a trip's go in episode
  order. Copies and transcodes share the host's encoder cap — at most
  `MAX_TRANSCODES` of the two together — and a copy already being made is
  never interrupted for a transcode. **Remuxes have a cap of their own**
  (`MAX_REMUXES`, M20) and do not count against the encoders: a remux can be
  taken while the encode group is full, **provided the worker has a free
  slot** — the worker runs at most `WORKER_CONCURRENCY` jobs of any kind, so
  this holds only when `WORKER_CONCURRENCY` is larger than `MAX_TRANSCODES`
  (the defaults are both 2; production runs `WORKER_CONCURRENCY=3`, owner
  2026-10-13). Then a newly downloaded episode is playable in under a minute
  however many burn-in encodes or copies are waiting.
- FR-P4 Episode state visible to users: `preparing` (with %), `ready`,
  `failed` (with retry). A remux is retried once (two attempts); a source
  handed to the burn-in fallback (FR-P7) stays `matched` until the encode
  starts, and the reason it could not be copied is recorded on the job.
- FR-P5 The original source file is kept until retention removes it (so the
  rendition can be redone with different settings, by remux or by the burn-in
  encode). Nothing deletes a source while a remux, a transcode or a copy is
  reading it.
- FR-P6 **A small offline copy** (M19, owner 2026-10-05). On request, the
  server makes a second, smaller file of a `ready` episode for a device to
  keep (FR-S9): one MP4, at most `OFFLINE_HEIGHT` lines tall (a smaller
  source is never scaled up), in `OFFLINE_CODEC` (H.264 or HEVC) at
  `OFFLINE_CRF`, AAC stereo at 96 kbit/s, arranged so a player can start it
  before the last byte arrives, and with **the same subtitle and audio tracks
  as the rendition** (FR-P2), the subtitles burned in — drawn after the
  picture is scaled, so the text is as sharp at the copy's size as it was
  meant to be. The operator sets the three: 720p H.264 CRF 26 until
  2026-10-28 (the shipped defaults), **1080p HEVC CRF 28** on production
  since (owner: the 720p copies were too soft on the iPad). Measured on
  SubsPlease 1080p sources (8 Mbit/s), a 24-minute episode is 227 MB the
  first way and about 254 MB the second, for 3.8× the encode time. The codec
  string a device checks before downloading (`canPlayType`) names the level
  that fits the copy's height. It is made from the source the server
  still holds; once that source is gone no copy can be made and the device
  takes FR-S7's full-size file instead. A request for an episode whose copy
  already exists, or is being made, starts nothing new. **Every copy made
  since 2026-10-30 carries its SHA-256** (owner), computed before it is
  offered and published with it, so a device can check the bytes it holds
  (FR-A12's verified delivery); older copies have none and are checked on
  their length. The copy is checked
  before it is offered (the expected codec, no taller than the cap, no shorter
  than the tracks it was made from, playable while downloading; a source that
  reports no length at all is refused too — a real one always has one); a copy that
  fails the check is never served, the request reads "failed", and it is not
  retried automatically — the same encode would fail the same way. **Except
  when the source itself is broken** (owner, 2026-10-29: copies were made from
  half-downloaded files): a source that is missing, unreadable or without a
  length, or a copy that comes out shorter than its source, while a trip is
  still waiting on the episode, is retried **once** — the copy and the source
  are removed and the episode fetched again for the trip, then the copy made
  from the new file; a second failure stays "failed". An encoder failure is
  never retried this way. An encode
  that died without saying so (its worker killed, its attempts used up) also
  reads "failed" rather than "preparing" for ever; asking again starts it
  afresh. **A new copy is refused** (owner, 2026-10-06), and the device takes
  the full-size file instead, while the data volume is under its floor
  (FR-T6), and when the requester already has 10 copies queued or being made
  or the host has 30 — a copy already made is still handed out either way, and
  a trip's copies are counted by the trip, not here. A copy waits behind every
  episode being prepared for streaming (FR-P3), so on a busy host it can take
  a while to start. Changing the copy settings does **not** re-make copies that
  already exist (owner, 2026-10-06); they are recorded with the settings they
  were made with. Every signed-in account
  may ask for and fetch a ready episode's copy; the copy
  is behind the same session rule as every media route, its path is derived
  from the episode id, and it is fetched in resumable pieces like FR-S7's
  file. A copy is deleted with its episode (FR-T1) and on its own when nobody
  has fetched it for `offline_idle_days` (FR-T7). Trips (FR-A12) build on
  it: a trip's episode gets its copy whether or not it is `ready`.
- FR-P7 **Copyability and fallback** (M20, owner 2026-10-13). Before a remux,
  the source is probed: video that every Safari and Chrome plays as it is —
  H.264, 8-bit 4:2:0, Baseline/Main/High profile, level 5.1 at most, no larger
  than 1080p, progressive — is copied. Anything else (10-bit "Hi10P", HEVC,
  4:4:4, above 1080p, interlaced) is handed to the burn-in encode of FR-P1,
  queued under `MAX_TRANSCODES`; the remux job finishes saying so, with the
  reason ("10-bit"). Audio is never a reason to fall back: non-AAC audio is
  converted in the remux. An admin can force either path for one episode.
- FR-P8 **Playing while downloading** (M20 T6, owner 2026-10-13). An episode
  somebody pressed play on (FR-A14) can be watched while its file downloads:
  the single is fetched sequentially (FR-A5) and a **live remux** feeds the
  file's bytes to the same remux as FR-P1 as they arrive, publishing a growing
  (EVENT) playlist that the player streams up to the download front. Only
  when all of these hold: the download is a **single** (a batch waits — also
  one preferred to the episode's single on seeders, FR-A4), its
  video file is **Matroska** (an MP4 waits: its index may be at the end), the
  head of the file is **copyable** (FR-P7), and the file's name passes the
  **pre-match gate** (FR-L4's stated exception); the head must also **state
  the episode's duration**, and the torrent must not hide pad files in front
  of it. Otherwise the episode plays when its download finishes, and the play
  request says so once the live remux has looked ("This episode will play when
  its download finishes"). The player is not offered the stream before its
  first segment exists. How far the download is, is counted only
  from **hash-checked pieces in a row from the file's first byte** — never from
  the file's size or time, which qBittorrent sets up front — and no byte past
  that front is ever read. With no progress for `LIVE_IDLE_MINUTES` (10) the
  live remux stops (what was cut stays playable) and tries again five minutes
  later (at most twelve times in a row); a download that is cancelled or
  stalls ends it and its files go. A restart never empties a stream somebody
  is watching: it catches up beside it and takes its place. When
  the download finishes the ordinary match runs; once it links the very file
  the live remux was cut from, that output **becomes the rendition** without a
  second remux (the player's URLs do not change). The live remux restarts from
  the file's first byte whenever it starts, and its output is the same each
  time. One live remux at a time per worker (`MAX_LIVE_REMUXES`, 1).

  **What the viewer sees** (M20 T7). While `/play` carries `live` and
  the download has not ended, the player:
  1. measures the episode by the server's **expected duration**, never the
     media element's (FR-S4), so the bar, the clocks, the end overlay and every
     progress report are against the whole episode;
  2. starts at the resume position or 0, **never at the download front** —
     hls.js is told not to chase the live edge, and Safari is put at the start
     after its metadata loads;
  3. draws the **download front** on the scrubber as a second, fainter bar
     (the further of what has downloaded and what the player can reach; it
     never moves backwards). Seeks follow what the player can reach — its
     seekable range, or where the playhead already is, whichever is further —
     not the server's number: Safari keeps three target durations back from
     the end of a live playlist and plays past that point, so a seek back from
     there is made at once (Safari clamps it to its range);
  4. turns a seek past that reach (less 1 s) into a **pending seek**: the
     playhead goes to just short of the front, a line over the picture says
     "Downloading — 43 % · 12 seeders · will jump to 12:30", and the jump
     happens once the front is 6 s past the target (once the download has
     ended or the episode is adopted, as soon as the player's front is within
     6 s of the target, or to the end when the target is past the file's real
     end; dropped if playback reaches the target on its own). A later seek
     replaces it. The same line, without the jump, shows when playback has
     caught up with the front. While a **resume** waits this way, progress is
     reported at the resume position, not at the front;
  5. says **"Few seeders — the download may be slow."** (dismissable) while
     the release has fewer than 3 seeders — the default of `min_seeders_warn`,
     which the play payload does not carry;
  6. asks `/play` again **every 5 s** for those numbers, and stops when the
     playlist has ended or the episode has been adopted (`live` gone); a
     failed ask leaves the video playing. When the episode becomes `ready`
     the same URLs keep playing with no reload, and the live line, the front
     bar and the clamps go away.
  No completion receipt or completion is possible before 90 % of the expected
  duration (FR-S4), however much the element thinks it has — also after the
  episode was adopted, until the element's own duration is at least 90 % of
  the expected one. A copy of the episode on this device (FR-S9) plays as a
  whole file: none of the above applies to it, and `/play` is not polled.

### 4.5 Streaming and player
- FR-S1 The client plays HLS in the browser (hls.js; native HLS on Safari).
  Playlists and segments are served by the server behind auth. A remuxed
  rendition (FR-P1) is served with its **subtitle rendition**: the master
  playlist offers the WebVTT track, on by default, and the subtitle playlist
  and segments are cut from the stored track on request, each cue in the one
  segment it starts in. **Subtitles are on by default** whenever the rendition
  has them, in FR-P2's language; the user can turn them off with the player's
  CC button, and that choice is remembered on that device (FR-S10).
  **The player starts playing on its own** (owner, 2026-09-17): opening an
  episode is the decision, and the page presses play as soon as the source is
  attached and the resume seek (FR-S2) has been made. The browser's autoplay
  policy has the last word, so there are exactly two attempts and no loop — if
  audible playback is refused, one muted retry with a small, quiet "Tap to
  unmute" pill over the control bar that turns the sound on without
  interrupting playback; if even muted playback is refused, the existing play
  button is the answer and no error is shown, because nothing went wrong.
- FR-S2 Resume: on open, the player seeks to the user's last position if it
  is > 10 s and < 95 % of duration. The last position is the **newer** of the
  server's and this device's (owner, 2026-10-08): progress watched on the
  device and not yet synced, or newer than what the server holds, wins; a
  position another device moved on the server since this one last saw it wins
  over the device's; offline, the device's is used. The "Resumed from M:SS" notice auto-hides
  after five seconds; Dismiss closes it sooner. **While the episode is still
  downloading** (FR-P8, M20 T7), a resume beyond the download front waits: the
  player starts just short of the front, says it will jump, and makes the
  resume (with its notice) once the front is 6 s past it.
- FR-S3 Progress is reported every 10 s while playing and on pause/seek/close.
- FR-S4 An episode counts as **watched** when position ≥ 90 % of duration.
  **The duration** is the media's own once it has one, else the server's
  (the rendition's recorded length) — except **while the stream is live**
  (M20: a stream still being cut from a download), when it is always the
  server's expected duration and never the media element's, because a
  growing playlist reports a length only as long as what has downloaded and
  90 % of that is not 90 % of the episode. **The server guards this too**
  (M20 T6): a completion reported for an episode that is not `ready` is
  refused when the reported duration is under 90 % of the expected duration
  the live remux read from the file's header — the position is kept, the
  episode is not marked watched — and **refused outright when no expected
  duration is known** for an episode a live remux stands behind, so no client,
  however old, can trigger a MAL write from a truncated duration. This sets WatchProgress.completed, advances ListEntry.progress if this
  episode number is greater than current progress, and enqueues a MAL sync.
  If the show is not on the user's list, watching it adds it as Watching
  (the act of watching is the user's choice); status is never changed
  automatically beyond FR-W5's auto-complete. **Crossing 50 %** (M20) is
  bookkeeping too: a progress report — live, or replayed from a device that
  watched offline (FR-S8) — that moves the position across half the duration,
  upwards, triggers a recompute of the acquisition window so FR-A1's halfway
  prefetch takes effect; it touches no list entry and writes nothing to MAL.
  **Un-marking** an episode (revised by the owner 2026-09-13, superseding the
  2026-09-07 clarification) is a user-originated event: it clears the
  completion row and, when the user's list progress *equals* that episode's
  number, lowers progress to N−1 with one logged progress write carrying the
  previous value. This is the only path on which Arc lowers MAL progress, and
  only because the user asked; the FR-M4 guard that refuses a lowering
  progress write still refuses every automatic one. An un-mark of any other
  episode clears the row alone — above the progress there is nothing to lower,
  and below it a rollback would claim something about the episodes in between
  that the user never said. The status is never rolled back: a show FR-W5
  completed stays completed, because "completed" is the user's word (FR-W2).
  Un-marking never creates a list entry.
  **The latest finish** (M21): every crossing of the mark that passes the
  live-duration guard above, and every manual mark (FR-W3), also stamps the
  episode's *latest finish* for that user — in normal and rewatch mode
  alike — while the first completion's time stays as it was written. A
  demand ends on it (FR-A14), a rewatch pass counts its episodes by it
  (FR-W7) and retention anchors on it (FR-T1); an un-mark clears it. Every
  progress report also moves the user's **walk** on the show (FR-A1): to the
  episode before this one while it plays, to this one once it is finished;
  that is acquisition bookkeeping and touches no list entry. **In rewatch
  mode** (FR-W7) a report records the position and, at the mark, the latest
  finish, and **nothing else**: no list progress, no entry created or
  activated, no status change, no FR-W5 auto-complete and no MyAnimeList
  write; an un-mark in a pass clears that pass's finish only and never
  lowers the list. In normal mode, finishing an episode ahead of the list
  (a click on episode 9 of a show at 3, FR-A14) raises the progress to 9 as
  above — the existing rule, simply easier to reach since M21.
- FR-S5 **The end of an episode is two moments** (owner, 2026-09-17, replacing
  the single overlay at the completion mark).
  1. *Crossing the completion mark* (FR-S4's 90 %, unchanged) is bookkeeping,
     and gets a receipt: a small, quiet "Marked as watched" toast over the
     picture for about four seconds, dismissable by a click, carrying no
     action. Nothing is offered and no overlay appears — the decision about
     what to watch next is ten minutes away. A rewatch crosses the same mark
     and says nothing, because the completion is not new.
  2. *The end itself* — with 1:30 or less remaining, and again when the media
     ends — gets the overlay: **Next episode** (offered when there is a
     next episode and it is ready **or can be fetched on demand** (FR-A14,
     M20): pressing it then asks the server for it and opens the player, which
     waits for it; a refusal is shown in the overlay as the server's sentence;
     when the next episode exists but is neither, or the episode was the last,
     the overlay says so instead of drawing a dead button), **Keep watching** (puts the overlay away for the rest of that
     playback; Escape does the same) and **Back to the show**. The episode
     keeps playing underneath, the overlay takes no keyboard focus so the
     shortcuts of FR-S6 keep working, and nothing auto-advances while the
     episode is still playing. Both the
     toast and the overlay render inside the fullscreen element.
     **Auto-advance at the end** (M22, the orchestrator's call on the
     owner's delegation, revertible): when the media **ends** (not at 1:30
     left), the overlay has not been put away, and the next episode is
     **ready** (on the server or on this device), the card reads **"Next in
     10 s"** with a countdown ring; at zero the next episode opens if it is
     ready; an episode that would have to be fetched is never demanded by
     the countdown — the card offers Next and waits for the press (pressing
     it demands the episode and opens the waiting player as above; the
     countdown is not a user-originated press, CLAUDE.md's acquisition
     non-negotiable, 2026-12-25). **Keep watching** or Escape cancels the
     countdown. There is **no countdown** after the last episode of a rewatch
     pass (FR-W7) or of a season: at a season's end the card offers Next
     season (item 3) with no countdown, and with no next episode there is
     nothing to count down to. The 1:30 card itself is unchanged.
  3. *The end of a season* (owner, 2026-10-18, after the real-iPad check).
     When the episode has no next episode of its own show **and** the show
     is finished there (the episode's number reaches the episode count the
     source states, whatever the status; with no stated count, the status is
     finished — never on an airing show that simply has no next row yet),
     and the catalogue's `SEQUEL` relation resolves to a **series** Arc has
     (TV, then TV short or ONA, then the earliest year; a film, OVA, special
     or music sequel is never "the next season", and a sequel not in Arc's
     catalogue is not offered), the overlay's primary
     action is **Next season** — "Next season: {title} · Episode {n}", the
     sequel's lowest-numbered regular episode — on the same ready / fetchable
     rule as Next, and the control bar's Next glyph points at it too. When
     the sequel's episode is neither, the overlay (and the glyph's label)
     says it "hasn't aired yet" for a sequel that is only announced or whose
     episode has not aired, and "isn't ready yet" otherwise. Pressing it on a
     sequel the viewer is already fetching and whose episode is ready just
     opens it. Otherwise the press first makes the sequel's entry active
     through the ordinary list write — **an absent sequel is added to the
     list as Watching** (an explicit status change, sent to MyAnimeList like
     any other), a dormant watching or planned one is touched (FR-A9) — and
     then, for an episode not ready, demands it (FR-A14) and opens the
     waiting player. A sequel entry in any other status (completed, on hold,
     dropped) is never written by the press: a ready episode just opens, and
     a not-ready one is demanded like any aired episode (FR-A14, M21; until
     M21 it was offered only when a sample already wanted it). "Fetchable"
     here is what the demand accepts: aired and not ready. During a rewatch
     pass the press follows FR-A9's carry-over rule instead (FR-W7, M21). No
     special prefetch: an active sequel's episode 1 is in the
     ordinary window (FR-A1) on its own. The offer is not worked out while
     the opened episode is still pending or playing from its download
     (FR-P8): a last episode watched that way shows it once it is ready.
- FR-S6 Keyboard shortcuts: space, arrows (±5 s), f fullscreen, m mute.
  While the episode is still downloading (FR-P8, M20 T7), → and End are held
  to the download front (1 s short of it) rather than waiting; a key seek
  cancels a pending one.
- FR-S7 **A prepared episode as one MP4 file** (owner, 2026-10-04; revised
  2026-10-05). The route that feeds Keep offline (FR-S9): any signed-in user
  can fetch a `ready` episode as one MP4 file. **There
  is no file link in the UI** (owner, 2026-10-05: "i dont want a save file
  option, not needed") — the "Save file" control is gone; the route and the
  payload's `download_url` stay because the in-app downloader uses them. The
  file is exactly
  what the player streams — the prepared rendition (a burn-in one, or a
  remux with no text track: see the end of this item) —
  joined into one file on the fly, so nothing is re-encoded and nothing extra
  is stored. It is named after the show and the episode number
  (`Frieren - 12.mp4`), from Arc's own data, never from the request. The
  download is resumable (byte ranges, a validator that changes when the
  episode is re-prepared) so a later in-app offline mode can fetch it in
  pieces. An episode that is not ready, or whose prepared files are not all
  present and intact, cannot be downloaded (404, never a partial file). Since M19 the
  route is **the fallback**, not the first choice: Keep offline takes the
  small copy (FR-P6) whenever the server can make one, and comes here only
  when the episode's source is gone (owner, 2026-10-05). **A rendition with a
  text subtitle track is refused** (404 with the reason, M20, owner
  2026-10-13): one MP4 cannot carry the WebVTT track, so the full-size file
  would play without subtitles; the payload sends no `download_url` for such
  an episode and the device waits for the small copy. A burn-in rendition,
  or a remux of a source with no subtitles, is joined as before.
- FR-S8 **Progress made offline is kept and synced later** (owner,
  2026-10-04: "we gotta make sure we hold on to the records to sync them in
  later when ipad is back online"; revised 2026-10-05). When a progress
  report, the mark-watched control or its undo cannot reach the server (no
  response, a server error, an expired session), the client keeps the record
  on the device and replays it when the connection is back (on reconnect,
  every 15 s, when the page is hidden or closed). Online, FR-S3 is unchanged.
  The rules:
  1. A **completion is its own record**, made the moment a sample that failed
     to send reaches FR-S4's 90 % (or the user presses mark watched offline),
     and is never overwritten by a later, lower sample; an explicit
     **un-mark** is its own record too. Position samples for one episode keep
     only the newest. Records replay in the order the device made them (its
     own sequence, never its clock). The player's last report when a page
     closes, whose arrival is never confirmed, is kept as a position only —
     never as a completion — and not at all once the server has said the
     episode is completed.
  2. A replayed completion **is the user's watch completion**: it takes the
     same path as FR-W3's mark, so it raises list progress only upwards, logs
     one MAL progress write with the previous value, and is idempotent — a
     second replay, or one the server already had, changes nothing. It is
     ignored if the user un-marked that episode at or after the moment it
     was made (the un-mark time is recorded; owner, 2026-10-05). A replayed
     un-mark follows FR-S4's un-mark rule unchanged, and is ignored if the
     episode was completed again after it or the list entry was changed after
     it. A replayed position is ignored if the server already holds a newer
     one.
  3. **Time**: each record's time is the device's, corrected by the
     device's clock skew (the batch says when it was sent) and held within
     the last 30 days and no later than now.
  4. **Nothing is dropped silently.** A record the server can never use (the
     episode no longer exists, an invalid record) stays on the device and is
     shown in Home's own-failure banner (FR-W6) with its reason until
     the user dismisses it. A record the server could not apply just then is
     kept and sent again; records still failing after ten minutes and three
     attempts are shown in the banner as "not yet synced" with the last
     error, and are never deleted automatically.
  5. Records **belong to the account** they were made under: signing in as
     someone else neither deletes nor sends them; the banner says they are
     waiting for their account.
  6. Where the browser cannot store data (a private window) the records are
     kept in memory, and the banner says they will not survive a reload.
  7. An episode with a queued mark or un-mark shows a quiet "pending sync"
     state on the show page instead of the control, so it is not pressed
     again; the pages refresh once the server has taken the records.
- FR-S9 **Episodes kept inside Arc, to watch with no network** (owner,
  2026-10-04: "so i can use arc when traveling"; the design is Audiosey's).
  **Keep offline** downloads the episode into Arc's own storage on this
  device, where Arc's player finds it — the server's **smaller copy for
  devices** (FR-P6) when it can have one, else FR-S7's full-size file (item 7,
  owner 2026-10-05). It is **one icon button, the same in
  two places** (owner, 2026-10-05): on a ready episode's row on the show page,
  beside the Watched control, and in the **player's top bar**, opposite the
  back button. A download glyph when not kept; a ring that fills while
  downloading (tap to pause); a quiet dotted ring while queued (tap to take it
  out of the queue); the ring held where it stopped while paused (tap
  resumes); a small warning mark when it failed (tap tries again); a filled
  check when it is on the device, where a tap opens a small menu in the page —
  which copy it is and its size ("Smaller copy for this device · 210 MB" or
  "Full-size copy · 700 MB"), **Remove from this device**, and a link to
  Downloads — never a browser `confirm()`. While the server is still making
  the smaller copy the button reads **"Preparing on the server"**: a dotted
  ring, filled with the server's percentage once it has one, and a tap stops
  waiting (the wish goes; the server keeps or expires its copy on its own). A paused or failed download's
  reason is a short line beside it (the row's secondary text; under the
  episode line in the player). Downloading the episode being streamed does
  not interrupt it, and the player does not switch to the device copy
  mid-playback: it is used the next time the episode is opened. While the
  player is playing *from* the device copy, Remove is disabled and says why
  (remove it after leaving the player). Hidden,
  with no error, where the browser cannot keep files this way (no
  origin-private file system or no workers). **Since M22 (FR-A17)** the
  button is on **every aired episode**, not only a ready one, and in the
  player's waiting view: on an episode the server does not have yet a press
  asks Arc to fetch it (a keep), and the button reads "Arc is fetching this
  episode (43 %)" until it is ready, then carries on as above; "Tap to stop
  waiting" withdraws the keep. In the M22 look the row's button is a
  "Download" pill (icon and ring) rather than a bare icon; its states and
  taps are the ones above.
  1. **States**: not downloaded → queued → downloading (a percentage) →
     downloaded ("On this device"), or paused (by the user; when the app was
     closed; waiting for a connection, which carries on by itself) or failed
     (out of space, signed out / not allowed, gone from the server, a file
     that did not add up, a file the player would not play, removed by the
     device to free space, any other error), each with its reason in words and
     Resume / Try again. One download runs at a time, in the order asked.
     A full device surfaces as a pause that says so ("This iPad is out of
     space — free some room and the download continues"), never as a stall
     or a failure, and **holds the queue**: nothing else starts only to fail
     the same way. Each time Arc comes back on screen or online, and on the
     trip's minute tick, Arc tries the paused download's next write; once one
     lands the queue carries on. The browser's storage figures never decide
     this (on an iPad they can show gigabytes free on a full device), only a
     write does. A download the device interrupts mid-write (Arc sent to the
     background, the iPad locked) is retried at once on a fresh writer, or —
     off screen — paused with "Arc was put in the background while
     downloading; it resumes when Arc is back on screen" and resumed by
     itself; the next episode is never handed to a writer that just failed.
     None of this ever resumes a download paused by hand (owner incident,
     2026-10-07).
     A downloaded episode whose file the device later removed is shown as
     "Removed by the device to free space — Keep offline again", with Try
     again and Delete, never silently dropped; downloads waiting when the app
     closed come back paused. Two Arc windows never download one episode at
     once: the second says "Downloading in another Arc window".
  2. **Resume and change**: the download is fetched in 8 MB pieces and
     resumes from what is on the device after a pause, a lost connection or
     the app being closed. An episode re-prepared on the server meanwhile
     (its validator changed) starts again from zero, never spliced. Arc asks
     the browser for persistent storage on the first download. A deleted
     download's file is removed only once nothing is writing it, a new
     download of an episode never resumes from bytes no download vouches for,
     and any such leftover file is removed at launch. An episode another
     account on the device already keeps is confirmed with the server (this
     account may have it, and it is the current encode) before it counts.
  3. **Playback**: a downloaded episode plays from the device in Arc's own
     player, online or not; one that is not downloaded streams as before.
     Autoplay, resume, the end-of-episode moments and progress reporting are
     FR-S1–S5 unchanged; progress made with no network goes through FR-S8's
     queue and reaches Arc and MyAnimeList on reconnect by FR-S8's rules.
     The position is kept on the device for every episode, streamed or
     played from the device, and resume uses the newer of it and the
     server's (FR-S2, 2026-10-08). Offline, resume uses the last position
     watched on this device, and
     previous / next lead to the nearest downloaded episodes of the show.
     When neither the file nor the download knows the episode's length, the
     player does not seek to a stored position.
  4. **The app opens with no network.** A failed request is not a sign-out
     (a real "not signed in" answer is): the device remembers the signed-in
     user, Home and every show page opened, and per downloaded episode
     the show title, episode number and title, duration and poster. Downloads
     and the player for downloaded episodes work in full offline; Home
     and a visited show page show their remembered copy; every page carries
     a "You're offline — your downloads are here" line linking to Downloads.
  5. **Belongs to the account**: downloads, remembered pages and posters are
     recorded per user and only that user sees or plays them on that device.
     Signing out — or the server ending the session — forgets the remembered
     user and pages, and stops and hides the account's downloads at once;
     queued progress (FR-S8) and downloaded files stay until the user deletes
     them, and a download stopped for want of a session carries on when the
     same account signs in again. **A sign-out made with no network** takes
     effect on the device at once and is sent to the server at the next
     launch or reconnect; until the server has it, the app stays signed out
     (so a shared iPad cannot be signed back in by the old cookie).
  6. **Lifecycle**: a downloaded episode is the user's copy and keeps playing
     on the device after retention (FR-T*) removes the server's rendition.
     Removing the installed app from the Home Screen deletes its downloads
     (iOS); the Downloads page says so. iPad and iPhone stop downloads while
     Arc is not on screen; the page says that too, and a download carries on
     when Arc is back on screen or back online. A downloaded episode the
     server later re-prepares keeps playing the device's older copy; nothing
     says so yet (deleting and downloading again fetches the new one).
  7. **The smaller copy** (owner, 2026-10-05: a 700 MB episode is too big to
     carry). Keep offline asks the server for the episode's small copy
     (FR-P6, about a quarter of the size). If it is ready it downloads at
     once; if the server is still making it, the episode reads "Preparing on
     the server" (with the server's percentage once known), Arc asks again
     every 20 seconds while it is on screen and whenever it comes back on
     screen or online, and the download starts by itself when the copy is
     ready. Pausing or removing it stops the asking. If the server could not
     make it (including a copy whose job died on the server), the episode
     says so with Try again (which asks again). If the server no longer has
     the episode's source to make one from, is short of disk, or already has
     too many copies waiting, or **this
     device cannot play the copy's video format** (checked against the
     device's own player before downloading), Keep offline takes the
     full-size file instead, without fuss. No answer from the server is
     "Waiting for a connection" and is asked again — never dropped. If the
     smaller copy disappears from the server while the device is downloading
     it (cleared as unused, or re-made), Arc asks the server again by itself
     and carries on from its answer — waits while it is made again, starts the
     new copy afresh, or takes the full-size file — once; if it happens again
     before a download finishes, the episode says it is gone, with Try again.
     The two
     copies are separate files on the device, so two accounts keeping
     different copies of one episode never touch each other's. An episode
     already on the device as a full-size copy stays as it is (no automatic
     re-download, and no "replace with the smaller copy" yet). The Downloads
     page says quietly which copy each episode is ("smaller copy" / "full
     size") and lists one still being made as "Preparing on the server".
  8. **Trips on the device** (FR-A12, M19 T6, 2026-10-06). The show page
     offers **Prepare for a trip** (where the
     browser cannot keep episodes, or cannot play the small copies' video
     format, a one-line sentence says so instead): how many episodes, from 1
     to whichever is fewer of the server's cap (`trip_max_episodes`, sent on
     the show page) and the episodes aired after the viewer's progress, the range it takes ("Episodes 4–15"), a size labelled as an
     estimate (the server's estimate of one copy, the median of its recent
     copies — about 254 MB at 1080p HEVC; 2026-10-28) beside what the browser
     reports free, and one action. When the browser reports room for fewer
     episodes than the cap (at the estimate plus a tenth each, after setting
     aside — at the same rate — what the user's other active trips still have
     to bring: less what this device already holds of them, and nothing for
     an episode the viewer took off this device by hand), the card
     says "The browser reports room for about N episodes on this iPad (X free
     of Y, about Z of it kept for your other trips). It is an estimate: the
     iPad's own storage can fill up first." and the stepper stops at N; with
     no room for one, the action is off (owner, 2026-10-07). The panel of an
     active trip says prominently when one of its downloads is paused because
     the device is full, with a link to Downloads. A refusal is a
     sentence: this show already has a trip being prepared, the server
     is short of disk, nothing has aired after the viewer's progress, more
     episodes than the server allows. While the trip is active its panel on
     the show page lists every episode where it stands — this device's copy
     first, else the server's phase — with **Ask again** for an expired
     episode or one no longer on this device, **Cancel trip** behind an
     in-page confirmation, and a line saying downloads run while Arc is open
     and that the server keeps each copy until this device has it (at most
     until the trip's deadline; the server also ends the trip, and the
     panel goes, once every episode of it has been watched — FR-A12). A trip started on another device (owner,
     2026-10-30; FR-A12) shows each row as "Kept on another device" and
     offers neither Ask again, a keep button nor Choose pack; Cancel trip
     stays, and the room check counts only this device's trips. In the
     moment before the device knows its own id, a trip that names a device
     reads "Checking this device…" and offers nothing but Cancel.
     **While Arc is open** (any page, the player included) the device asks
     about the trip on opening, every minute, when Arc comes back on screen
     or online, and when the live stream says a copy changed; each episode
     the server has ready — it sends the copy's address once it can be
     downloaded — is downloaded by itself through the usual queue;
     an episode already on the device (either copy) is confirmed at once; a
     download the viewer paused by hand stays paused; an episode the viewer
     deleted from the device is not fetched again until Ask again. When a
     trip copy is whole the device **confirms** it to the server, asking
     again on launch, reconnect, return to the screen and every minute until
     the server has heard (the Downloads page says "telling Arc it arrived"
     meanwhile); deleting one tells the server too (best effort). The
     Downloads page groups a trip's episodes under "Trip · show · N
     episodes · total size" with how many are on the device and how many
     are still on their way, and offers Cancel trip while it is the active
     trip and Arc is reachable; a trip another device keeps is listed apart,
     muted, under "Kept on another device" (with nothing on the device, the
     page says "Nothing is downloaded to this device; the trips below are
     kept on another device."). Only this device's trips (and
     one no device has claimed yet) download by themselves. In the player, a trip-only episode with no
     copy on this device says "This episode is only for your device — keep
     it offline first" with a link to Downloads; with a copy it plays from
     the device; previous / next prefer a downloaded episode where the
     server's neighbour is not ready. Somebody else's trip-only episode
     reads "Not prepared for streaming" on its row, with nothing to play or
     keep. A kept trip episode that the viewer's look-ahead later reaches is
     prepared for streaming as usual (owner, 2026-10-06): its row becomes an
     ordinary ready row, and the copy on the device still plays and still
     shows as on this device.
  9. **A watched copy leaves the device by itself** (owner, 2026-10-08).
     Once an episode is watched (FR-S4) **and the server has accepted that
     completion** — an online report at or past the mark the server answered
     as completed, the mark-watched control answered, or a completion queued
     offline (FR-S8) that the replay applied — the device copy is removed,
     exactly as Delete would: the file and the record go, a trip episode's
     deletion is told to the server (and the trip does not fetch it again),
     and the storage figures update. A completion still waiting in the queue
     does not count: the file stays until it syncs; a stale replay (the user
     un-marked it later) does not count either. The removal happens at
     launch, on every trip tick, hourly, and after each sync that reached the
     server — never while that episode is open in the player (a session that
     just completed waits until the player is left), and only for the
     signed-in account's own copy. The Downloads page has a per-device switch
     **Remove episodes once watched** (on by default) and, while it is on, a
     **Keep** toggle on every row that exempts that episode; a row says
     "Watched · removing soon" between the server's answer and the removal,
     and "Kept" when kept. An un-mark before the removal cancels it; an
     un-mark after it changes nothing on the device (the episode simply
     offers Keep offline again). Downloading an episode already watched keeps
     it until it is watched again (to the mark). A completion the device
     never heard of as it happened — made before this rule shipped, or on
     another device — counts too (owner, 2026-10-08): at launch, at sign-in
     and on every reconnect or trip tick while online (at most once every ten
     minutes), the device asks the server which of its copies' episodes the
     account has completed, and a copy whose completion is no older than the
     copy is marked watched and leaves by the same rules; one completed before
     the copy was kept is a rewatch and stays. The server saying "not
     completed" never clears a mark, and a Kept copy is not asked about.
  10. **The device reports what it holds** (M20, FR-A15). The device tells the
     server which episodes it holds for the signed-in account — every
     complete download not marked watched (item 9), trip copies included —
     **at launch, on reconnect, when a download completes and when one is
     deleted**, so the look-ahead window skips them (FR-A1). The device names
     itself by a random id made once and kept with its downloads. Several
     moments close together make one report (a 5-second pause); a set that
     has not changed is not sent again within 10 minutes; with no network the
     report waits and goes on the next sync that reaches the server, or on
     reconnect. A trip copy's own delivered and
     deleted calls (item 8) carry on as before. Since 2026-10-30 (owner) the
     report carries, for each episode, the ETag, size and SHA-256 of what the
     device holds, the confirmation carries the hash and size the device
     checked, and a delivered trip episode the report leaves out is offered
     to the device again (FR-A12). The download manager keeps a log of its own
     decisions on the device, which **Send report** posts to the server for
     the operator (FR-A15). Since M22 the report made once a kept episode
     (FR-A17) has finished downloading is also what **ends the keep** on the
     server: a report newer than the press says the device holds it, and the
     server stops wanting it for that user.
  **A held copy is never removed on doubtful evidence** (M20.4 E, owner
  2026-10-30). A copy kept on a device is removed only by the user (Remove),
  by the watched-removal rule, by the server's own word that it is not the
  server's copy (`copy_mismatch`, small copy only), or — when a re-made copy
  replaces it — once the new copy is whole and on record and the episode is
  not open in the player. A storage read the device cannot answer, a media
  error, a 404 or a lost network never removes or truncates a held copy. A
  trip record left waiting on a row the server counts as delivered asks the
  server again once by itself. Downloads has a **Send report** control that
  posts the device's download log (this account's entries only) for the
  operator to read.
- FR-S10 **Subtitles at play time** (M20). A streamed episode whose rendition
  carries a text track (a remux, FR-P1/FR-P7) plays with that track showing,
  in FR-P2's language. The player's control bar has a **CC** button, shown
  only when the rendition has a text track (never for a burn-in transcode, and
  never for a device copy, whose subtitles are in the picture); pressing it
  hides the track, pressing it again shows it. The choice is remembered per
  account **on that device** (browser storage; nothing is sent to the server)
  and applies to every episode played there afterwards; a browser that blocks
  storage simply starts with subtitles on. There is no keyboard shortcut for it
  (FR-S6 is unchanged). Cues are drawn as white text on a
  translucent black box, sized to the screen's height so they read on an iPad
  — by the browser until M22, and by Arc itself since (FR-S11).
- FR-S11 **Subtitles always sit above the controls** (M22, owner 2026-12-25:
  the subtitles "need to always be above the playbar when its showing, so
  they should not be behind it"). Whenever the player's control bar is
  showing, no subtitle line is behind it or under it; when the bar hides,
  the subtitles return to their usual place near the bottom. Both kinds of
  subtitle follow the rule:
  1. **Text subtitles** (a remux's WebVTT track, FR-S10): Arc draws the cues
     itself, inside the player (and so inside the fullscreen element), rather
     than letting the browser draw them. While the controls show, the lowest
     line sits a small gap above the top of the control bar (the bar's
     height, plus the gap, plus the screen's bottom safe area); when they
     hide, it sits at its usual height. It moves with a short slide, not a
     jump. A cue the release places at the top of the picture (a sign)
     stays at the top. The look matches FR-S10's (white on a translucent
     black box, Arc's body font, sized to the screen's height). The cost,
     accepted: the viewer's own iOS caption style no longer applies.
  2. **Burned-in subtitles** (the transcode fallback, FR-P7, and every
     device copy, FR-P6), which are part of the picture: while the controls
     show, the picture is **fitted into the area above the bar** — scaled
     down and moved up just enough that its bottom edge sits above the bar,
     never cropped. When the black band under the picture is already at
     least as tall as the bar (a 16:9 picture on a 4:3 iPad, usually),
     nothing moves. When the controls hide, the picture returns to its full
     size. (Burned-in fit is the orchestrator's call on the owner's
     delegation, M22, revertible; the alternative was to slide the picture
     up and crop its top.)
  The top bar never moves subtitles. The CC button (FR-S10) works as before.

### 4.6 Watch tracking and list states
- FR-W1 Home shows **Continue watching** (episodes with a saved position that
  is past the start and short of the end, most recent first — whether or not
  the episode is also marked watched, so a rewatch stopped half-way is offered
  and resumes where it stopped; owner, 2026-09-11). **Short of the end means
  two things, and the first of them to happen wins** (owner, 2026-09-17): an
  episode leaves the shelf once the viewer is past the **completion mark**
  (FR-S4's 90 %) or once it has **less than three minutes left**, whichever
  comes first. Both are tighter than the resume ceiling of FR-S2 on purpose —
  an episode may still be *resumed* into its last minutes, because the viewer
  chose it, but Arc will not *offer* a credits roll as something left to watch.
  What takes its place is the next episode, under Ready to watch, which the
  FR-S4 advance has just made eligible. The episode must be **playable
  somewhere**: ready on the server, **or held on the viewer's own device** as
  a trip copy (FR-A12) they have not deleted — such a card says "On this
  device" and resumes from that copy (owner, 2026-10-08). Home also shows **Behind on** (followed airing shows with unwatched
  aired episodes), and **New this week** (episodes that aired in the last 7
  days for followed shows). As shelved since M15
  those are Continue watching, Catch up, and This week plus **Ready to watch**:
  every episode Arc holds a playable file for, on a show the viewer is
  watching, has planned or has on hold, that they have neither started nor
  watched (FR-W5) — **whatever it aired, and whether it aired at all**, newest
  file first (owner, 2026-09-17). It was the ready, unstarted half of New this
  week until then, which silently made it a shelf about the last seven days of
  broadcasting rather than about the files Arc is holding. The This-week
  shelf carries **no acquisition state** (owner, 2026-09-13): the episode, its
  air day, and a watched tick when the viewer has watched it (FR-W5). The tick
  belongs to **the episode the tile names** and to no other: a slot whose
  broadcast has not happened never carries one, whatever the viewer has watched
  of the show (owner, 2026-09-17). **Amended in M22** (the orchestrator's
  call on the owner's delegation, 2026-12-25, revertible): the shelf becomes
  the **Airing this week** list, and each row carries one **availability
  chip** — *Ready*, *Arriving*, *Airs Fri 18:00* (in the viewer's timezone)
  or *Watched* (the tick above) — and nothing more: never search, download,
  seeders or preparation detail. What Arc
  is doing about the file belongs to the show page, where FR-A7's per-episode
  state lives in full. The page also
  opened with a hero of season recommendations until M22, which is
  presentation over the same caches rather than a requirement of its own
  (owner, 2026-09-11). **Since M22** (the orchestrator's call on the owner's
  delegation, revertible) the hero is **the viewer's next episode** — the
  first of Continue watching, else of Ready to watch, with a thumbnail strip
  of the others that cross-fades the hero — and the season recommendations
  move to a **Picked for you** rail, so nothing is lost; with nothing to
  watch the hero falls back to those recommendations. Home also gains an
  **Arriving now** panel: the episodes the viewer has a live want on that
  are searching, downloading or being prepared, with their progress, and
  counts of their open demands (FR-A14) and keeps (FR-A17) against each cap.
  Only the viewer's own wants, and only episodes on their way: an episode
  that is ready, not aired, failed or unavailable (the last two are FR-W6's
  banner) is not on it; downloading first (furthest along first), then
  preparing, then searching, at most twelve, each marked if it is the
  viewer's open demand or open keep. Showing it reads and never writes.
  That panel is acquisition state, which is why it is a panel of its own and
  the Airing this week chips stay availability only. The
  page **updates itself as episodes change state** — a tile appearing, a row
  flipping, a still arriving — with no notifications and no sound (owner,
  2026-09-13; that is the page itself — the native app's opt-in push is
  FR-N5). **Rewatch** (FR-W7, M21): for a show in an open pass the
  shelves read the pass — watched means finished in the pass, and Ready to
  watch offers that show's ready episodes not finished or started since the
  pass began, whatever the list status; Continue watching lists, for that
  show, only positions written since the pass began (a partial from before
  the pass is on Ready to watch instead, so the two shelves still never
  offer one episode twice), and its tiles on both shelves carry a small
  "Rewatch" label. Ready to watch also offers a ready
  episode the viewer has a live want on (a demand or a walk, FR-A14, FR-A1)
  and has not watched, whatever the list status.
- FR-W2 Users can set a show to watching / planned / on hold / dropped /
  completed, and set a score (1–10) from the show page.
- FR-W3 Marking an episode as watched manually is allowed (e.g. watched
  elsewhere) and is treated the same as FR-S4: it records the completion for
  that episode **and** raises ListEntry.progress to its number if lower, with
  one MAL progress write that never lowers. It writes no completion rows for
  the episodes below it — FR-W5's progress half already counts them. Its undo
  is FR-S4's un-mark, which lowers the progress by one when the episode is the
  latest watched.
  In the player it is **one control with the action as its glyph** (owner,
  2026-09-17): ✓ and "Mark watched" before, ✕ and "Mark unwatched" (label and
  hover) once the episode is watched, by either half of FR-W5. The one episode
  that keeps a ✓ is the one with nothing to press — watched by list progress
  alone, where FR-W5 says the control is not a button.
- FR-W4 Dropped, completed and on-hold shows generate no **list-window**
  wants (FR-A1). Since M21 such a show can still be fetched through what the
  user does on it — a demand (FR-A14), a walk (FR-A1) or a rewatch pass
  (FR-W7) — and setting a show dropped, on hold or completed in Arc ends its
  walk (a demand outlives it, FR-A14).
- FR-W5 **What "watched" means, and when a show completes itself** (owner,
  2026-09-13). An episode counts as watched for a user when its number is at
  or below that user's ListEntry.progress **or** the user has a completed
  WatchProgress row for it. Every place Arc shows a watched state reads that
  one definition: the show page's per-episode rows and its "Watched N / M"
  line, the home page's tiles, and the "play the next thing" pick. Each
  episode also carries **which** of the two said so, which is the same thing as
  whether the user can take it back (FR-S4): an episode *at or above* the
  list's progress is `arc` and offers "Unwatch" — at the progress because the
  un-mark lowers it, above because there is a completion row to clear — and an
  episode *below* the progress is `progress`, a plain non-actionable "Watched"
  with a tooltip pointing at where the undo is. One value, not a second flag:
  the only question the client has is whether the control is a button.
  For retention (FR-T1) an episode at or below a user's progress counts as
  watched by that user, with the grace period anchored on the list entry's
  last change; so a file the user skipped past is deleted on the same G-day
  schedule as one watched in Arc.
  When a progress advance brings progress to the show's episode count **and**
  the catalogue says the show has FINISHED airing **and** that count is known,
  the entry's status becomes `completed` in the same transaction, as one
  logged, user-originated status write to MAL alongside the progress (FR-M4,
  FR-M7). This applies **whatever status the entry had**, `on_hold` and
  `dropped` included (owner, 2026-09-13): finishing the last episode of a show
  you had dropped is the clearest statement anybody makes about a list entry.
  A show still airing, a show with an unknown episode count, and a rewatch of
  an already-completed show are never auto-completed; nor is any show in
  rewatch mode (FR-W7, M21). **While a rewatch pass is open** the watched
  state of that show reads the pass instead (M21): an episode is watched when
  it was finished since the pass started (source `arc`, with Unwatch, which
  clears only the pass's finish), and the list's progress counts for nothing
  until the pass ends — so the rows, the "Watched N / M" line, the home tiles
  and the next-thing pick all start again from episode 1.

- FR-W6 **Own failures on Home** (M16, owner 2026-09-12: "a user's own
  failures only"; the page was called Watch Now until M22). The home page carries, above the hero, a quiet banner of the
  things that have stopped **for this viewer**: an episode they hold a live want
  on — a window's (FR-A1: the list's, a walk's or a rewatch pass's) or a
  demand of their own (FR-A14) — whose state is
  `failed` (a transcode broke, FR-P4) or `unavailable` (FR-A6 found no release
  and retries daily), and their own MyAnimeList writes that did not land
  (FR-M6). Each row says what stopped, which show and episode, one sentence of
  why — the tail of the transcode's own complaint, or FR-A6's retry promise,
  never a page of ffmpeg output — and links to where it can be acted on: the
  show page for an episode, the sync log for a write. Nothing here is global: a
  want is per user and the log is per user, so an **admin sees exactly their
  own**, and the Admin jobs tab (FR-D3) remains the whole-queue view. Each row
  is **dismissable on its own**, and the dismissal is remembered per account in
  that browser rather than on the server — putting a row away is a statement
  about one reader's attention, not about the failure, which is still there and
  still on the show page. A failure that happens *again* comes back: the daily
  retry of an `unavailable` episode is new news, and a dismissal covers the
  failure it was pressed on and no other. A show with nothing wrong renders no
  banner at all. Failures are never notified: not by email (FR-E1, §8),
  and not by the native app's push, which tells only of an episode becoming
  ready (FR-N5).

- FR-W7 **Rewatch** (M21, owner 2026-11-03: "we will introduce a rewatch
  path, that will follow the same logic of normal shows, but not changing the
  mal entry."). A per-show switch on the show page, **Rewatch**, kept by the
  server per user, open on any show with an aired episode whatever its list
  status (a partly watched entry is allowed, and the list stays where it is).
  While it is on, the show is in a **pass**:
  1. *Fetching* follows the ordinary rules from the pass's position — the
     highest episode finished since the pass started, 0 at the start: the
     same N, thin-swarm N, halfway prefetch and device skip (FR-A1), the same
     slot rule (FR-A10) and the same demands (FR-A14). The show's list
     window is suspended for the pass.
  2. *Watching* is recorded as a pass completion (FR-S4's latest finish,
     later than the pass's start), which drives that show's watched marks
     (FR-W5), Continue watching and Ready to watch (FR-W1), the hero's pick
     and the next-episode offer.
  3. *Nothing is written to the list or to MyAnimeList*: no progress, no
     status, no entry created or activated (FR-A9), no auto-complete (FR-W5),
     no MAL write and nothing in the MAL log; MyAnimeList's own rewatch
     fields are left alone. A status or score change the user makes by hand
     during the pass is an ordinary user-originated write (FR-M4).
  4. *It ends* when the user turns it off, or on finishing the last episode
     of the pass: the show's last episode when it has finished airing and its
     count is known, otherwise the newest aired episode (owner-accepted
     2026-11-03). The player then says "Rewatch finished. Your list was left
     as it was." A pass never reopens by itself. A report recorded offline
     (FR-S8) is judged by the pass that was open when the device recorded it:
     a replay that arrives after the pass ended is still free of list and MAL
     writes and does not reopen it, and one recorded before the pass began is
     normal mode. A pass ends at the server's moment, never at a replayed
     recording time. **The pass keeps its tail**: the episode on which the
     pass ended, while still at or past the mark, and — for an hour after any
     end, by finishing or by the switch — any episode finished in it and still
     at or past the mark, so the credits playing on after the end are still
     the pass's and write nothing (2026-11-03).
  5. *Next season* pressed during a pass (FR-S5 item 3) carries the rewatch on
     to the sequel when the sequel's list entry has progress above 0 or is
     completed; otherwise it is the ordinary press, in normal mode (an absent
     sequel added as Watching; owner-accepted 2026-11-03).
  6. *Retention* is unchanged; a pass completion is a fresh watched anchor
     (FR-T1).
  The show page shows the switch (pressed while on) beside Keep files, a
  badge "Rewatching · ep X / Y", and the line "Your list and MyAnimeList are
  left as they are."

### 4.7 MyAnimeList sync
- FR-M1 Each user links their own MAL account via OAuth 2.0 (PKCE). Tokens
  are stored encrypted and refreshed automatically.
- FR-M2 On link, the user's full MAL list is **imported** as the baseline:
  status, progress, score. Arc list entries are created/updated; MAL is
  authoritative for anything Arc did not change.
- FR-M3 Periodic re-import (default every 6 h) pulls MAL-side changes. If an
  entry changed on both sides since last sync, the more recent change wins
  and the conflict is logged.
- FR-M4 Arc writes to MAL only for changes a user made in Arc: episode
  completed (progress), status change, score change, and an explicit un-mark
  (progress, FR-S4). Progress written to MAL never decreases as a result of
  automatic watch events — the explicit un-mark is the one write that lowers
  it, and the guard tells the two apart by the cause recorded on each queued
  row rather than by the endpoint.
- FR-M5 Every write is recorded in MalWriteLog with the previous value. A
  user can view their log and revert an entry, which writes the previous
  value back (and logs that too).
  The log also records, as non-writes, conflicts where MAL's newer change
  overrode an Arc change (`conflict`/`skipped`) and writes that could not
  apply (no MAL id).
- FR-M6 Writes are idempotent and retried with backoff; failures surface as a
  badge on the show and in the user's sync page.
- FR-M7 "Never write a change I did not make": there is no code path that
  writes to MAL except via a user-originated event (a list edit, a watch
  completion, an explicit un-mark) or an explicit revert. A completion, mark
  or un-mark made in **rewatch mode** (FR-W7, M21) is none of these: it
  writes nothing to MyAnimeList and nothing to the list entry.

### 4.8 Recommendations (phase 2)
- FR-R1 Recommendations page with an optional free-text mood prompt ("something
  short and funny", "like Mushishi").
- FR-R2 The server builds a candidate pool (≤ 40) from the cached catalogue:
  current and next season ranked by popularity, popular/well-scored shows in
  the user's top genres, and relations of the user's completed shows.
  Excludes anything in the user's list except `planned`, recaps/specials/
  shorts, and direct continuations of listed shows (those go to FR-R6).
  Revised 2026-09-10 after a three-model comparison showed pool quality, not
  the model, limited the picks.
- FR-R3 The server sends the user's history summary (top-rated, recently
  completed, dropped with reasons if any), the prompt, and the candidate pool
  to a language model (Gemini's free tier by default; Claude or OpenRouter by
  configuration) and asks for 3–5 picks, each with a **short argued case**
  (2–4 sentences) that references the user's actual history.
- FR-R4 Output is structured (JSON schema) so the client can render picks with
  covers and one-click "add to planned".
- FR-R5 Runs are stored so the page is instant on reload; pressing "Get picks"
  with the box unchanged is the refresh. Rate limit: 10 runs per user per day.
- FR-R6 "New in your franchises": alongside the picks, a deterministic list
  (≤ 8, no model call) of sequels, movies, side stories and spin-offs of shows
  on the user's list that the user has not added, each with a one-line reason
  ("Sequel to X, which you completed"). Added 2026-09-10 (owner decision):
  continuations are worth surfacing but are not the main recommendation.
- FR-R7 The model is behind a provider chain: Gemini free-tier models in
  rotation with a daily-quota cooldown, then a paid OpenRouter fallback
  (`openai/gpt-5-mini`); Anthropic selectable. Every run records which model
  answered.

### 4.9 Retention and cleanup
- FR-T1 **Delete after watching** (owner 2026-10-13, M20). An episode's files
  (source + rendition) are deleted when every user who wanted the episode has
  completed it and a grace period has elapsed since the last completion. The
  grace depends on how the episode stopped being wanted: after a **watch** it
  is `watched_grace_hours` (default 6 hours; the sweep is hourly, so in
  practice 6–7 hours); after a **drop** (FR-T2, or the show leaving
  watching/planned) and for a file **nobody ever wanted** it is **G** days
  (default G = 7). Every anchor runs its own grace and the files go only once
  **all** of them have run out: a completion seven hours ago does not cut
  short a drop eight hours ago that still has days to run. "Completed" here is FR-W5's definition — an episode at or
  below a user's list progress counts as completed by that user, anchored on
  that entry's last change (never earlier than the file itself) — so an
  episode somebody skipped past is deleted on the same schedule as one they
  watched in Arc. **The completion anchor is the latest finish** (M21): each
  user's latest crossing of the mark (FR-S4), not the first, so a rewatch
  completion — in a rewatch pass (FR-W7) or not — starts a fresh
  `watched_grace_hours` grace. A finished demand (FR-A14) and a walk's
  wants (FR-A1) follow the same rule as any want.
  Four **holds** keep an episode whose grace has run out, for as long as they
  last: (a) **any** user has pinned the show (FR-T8); (b) somebody has a
  partial watch on it (position above zero, not completed, and not finished
  since — a finish in a rewatch pass leaves the episode not completed but is
  a finish, not a partial) updated within
  **D** days, even with no want — a show on hold, say; (c) **anybody played
  it** within `watched_grace_hours`, and never less than 30 minutes (so a
  grace of 0 cannot delete an episode whose last minutes are still playing
  after the 90 % completion) — the last progress sample, which also covers a
  rewatch played but not yet finished; (d) its offline copy was
  **sent to a device within the last 10 minutes** — a download in progress.
  Hold (d) has a ceiling: a device fetching in a loop could otherwise hold the
  episode indefinitely, so it lapses 6 hours after the episode's grace ran out
  (or after the copy was made, if later; Arc records no first-serve time). A completion replayed from a device's outbox (FR-S9) carries the
  device's own time, possibly hours ago, so the next sweep may delete the
  episode at once; that is correct, the user watched it.
  An episode's small offline copy (FR-P6) is among its files and goes with
  it (M19). While a copy is being made from an episode's source, that source
  is never deleted; the episode waits for the next sweep.
- FR-T2 Additionally, if a user who wants the episode has not watched it
  within **D** days of it becoming ready (default D = 21) — counted from
  the later of the episode becoming ready and the user's last action on
  that show, so a show the user just came back to is not dropped by the
  next tick — that user's want is dropped for that episode, so a
  dropped-in-practice show does not pin files forever. A dropped want is
  revived only when the user acts on the show again in Arc. When no wants
  remain for any reason (watched past, show set to on hold / dropped /
  completed, removed from the list, or dropped as stale), FR-T1's grace
  applies from that moment; a want never disappears without leaving a
  grace anchor behind. For a want from a window (FR-A1: the list's, a
  walk's or a rewatch pass's) the user's last action on the show also
  includes the walk's last move and the open pass's start (M21). A demand
  (FR-A14) keeps its own clock: it goes stale D days after the later of its
  last press and the user's last play of that episode, in any episode state
  — a walk or a pass does not restart it (M21). A keep (FR-A17, M22) keeps
  its own clock too: it goes stale D days after its last press; a device
  asking after the episode's state does not restart it.
- FR-T3 Deleting files resets the episode to "not acquired"; if a user later
  rewinds or a new user wants it, it is re-acquired. The small offline copy
  (FR-P6) is deleted with the rest, row and file. **A single is re-acquired
  from the remembered release** (M20 T9): the torrent is removed from the
  client with its files, but its record is kept, marked evicted, and the next
  want re-adds that same release before any search (FR-A6). Only a release
  that did its job is remembered: one that finished downloading, behind an
  episode that is not `failed`, and that Arc had not decided against
  (stalled, rejected, cancelled, unreadable). A remembered release is
  forgotten 180 days after its files went (the hourly sweep), and a later want
  then searches as for a first fetch.
- FR-T1/FR-T3 for a **batch-backed** episode (FR-A11): what is deleted is the
  episode's **own file**, and the torrent is kept. The episode is charged the
  bytes of that file and nothing else — never the pack's total, and never
  another episode's file sitting in the same directory — so the rule above
  decides one episode at a time exactly as it does for a single. Before the
  file is removed Arc gives the claim back, so that the pack cannot fetch it
  again for another episode's sake, and the pack itself is then kept, stopped,
  or removed with its files by FR-A11's rule: retention of the last file of a
  show nobody is following any more is what ends a pack's life. The record of
  which file held the episode is **kept**, so FR-T3's "it is re-acquired" costs
  no search at all — a later want is served from the same pack. (FR-A11 is
  unchanged by M20 T9's remembered release: a pack already kept its claims.)
  **Leftover pack bytes** (M21, owner 2026-11-03, moved from M17). A want
  withdrawn mid-download leaves whatever had arrived inside the pack's
  directory with no file record naming it, which the per-episode rule above
  cannot see, and the pack itself may never reach deletion while somebody
  keeps the show. The hourly sweep therefore also deletes a file under a
  pack's directory (`downloads/batch/<hash>/`) when: the pack is one Arc
  knows and is **finished or gone** (a pack still downloading a wanted file,
  waiting for a pick, or being checked is kept whole); the file is not being
  ingested; no library file and no wanted claim names it; the torrent client
  has it at priority 0, or no longer has the pack (in any category, which the
  pack's own record must already say — a client that answers nothing, or an
  empty list, is never taken as "gone"); it has not changed for an hour; and
  it lies under the data root with no symlink on its path. Directories left
  empty inside the pack go with it; the pack's directory itself goes only once
  the client no longer has the pack, and a pack the client still has is asked
  to recheck itself after losing a file. It starts as a **dry run**
  (`batch_sweep_dry_run`, default on, FR-D2; `RETENTION_DRY_RUN` also keeps
  it dry) that only logs what it would delete, and the retention preview
  (FR-T4) lists the leftover files and their bytes. A directory under `batch/` that no pack names is out of its
  scope (FR-L1 already keeps the library away from it).
- FR-T4 Admin can see disk usage and manually delete or re-fetch. The
  preview of the next sweep gives each episode's reason with its grace in the
  anchor's unit ("…the 6-hour grace period ran out at 11:00 UTC on
  2026-06-01", "…the 7-day grace period ran out on 2026-06-01"), lists the
  episodes past their grace that a hold keeps and which hold, while free space
  is under the floor lists what the floor eviction (FR-T6) would then take —
  the same plan and reasons the sweep uses — and the disk
  view lists every pinned show with its bytes and how many users pinned it
  (M20).
- FR-T5 All of G, D, N are admin-configurable, and so is M20's
  delete-after-watching grace `watched_grace_hours` (default 6, 0..168).
- FR-T6 Acquisition holds itself while free space on the data volume is below
  an admin-set floor (default 10 GB): reconciliation, ingest and playback
  continue, no new search starts; it resumes on its own when space is freed.
  **A new trip (FR-A12) is refused while held**; an existing trip's episodes
  that have not started wait like any other. **As a last resort the hourly
  sweep then evicts** (M20, owner 2026-10-13): after its normal pass, while
  free space is under the floor, it deletes retained episodes **least recently
  watched first** (by the later of the last play and the last completion, so a
  rewatch counts; else the last drop; else the file's age), ignoring grace and
  pins, one at a time, until free space is a GiB above the floor. It never
  evicts an episode with a live want (which covers a pending trip episode), a
  download, match or encode in flight, one whose offline copy is being sent or
  that an active trip is waiting for, one somebody was part-way through within
  the last 24 hours, or one anybody played within the last 30 minutes; the
  want, the play and the copy are asked again immediately before each
  eviction. `RETENTION_DRY_RUN` is honoured, and in a dry run the episodes the
  normal pass would delete are not counted twice.
- FR-T7 **Idle small copies** (M19, owner 2026-10-05). A `ready` episode's
  small offline copy (FR-P6) that nobody has fetched for `offline_idle_days`
  (default 7, admin-editable, at least 1) is deleted by the hourly sweep — the
  file and its record, never the episode, which stays `ready` and streams; the
  next Keep offline makes the copy again from the source. The days count from
  the last time any of the file was sent, else from when it was made. A copy
  an active trip (FR-A12) is still waiting for is never idle: the trip's own
  `trip_copy_days` governs it. Copies
  count towards the disk usage FR-T4 shows. **A trip's copy of an episode
  that is not `ready`** (M19 T4) — its source already deleted when the copy
  was made — is **kept while an active trip's device holds it and its user
  has not watched it** (owner, 2026-10-30; about 260 MB per held episode for
  the trip's lifetime, the trip held to its deadline or until every episode
  of it has been watched), and deleted, file and record, once nothing waits for
  it or holds it any more: after its user has **watched** the episode (within
  the hour), when the trip **ends** (at its deadline, once every episode of
  it has been watched, on cancel, or when the next trip on the show starts; at least an hour after the last device
  confirmed it); at **expiry** (`trip_copy_days`, 14, counted
  from when the copy was made); at **cancellation** (FR-A12); and once
  its user's account is deleted. A `ready`
  episode's copy is never deleted by a trip: it follows the idle rule above —
  except while an active trip's device holds it unwatched, when neither the
  idle rule nor any of retention's deletions take it (2026-10-30).
- FR-T8 **Pin a show** (M20, owner 2026-10-13). A user may pin a show
  ("Keep files" on the show page): delete after watching (FR-T1) then skips
  every episode of it — source and rendition both are kept. A pin is per user
  and idempotent; the show's files are kept if **any** user has pinned it.
  Pinning fetches nothing, and only the disk floor (FR-T6) can still remove a
  pinned show's files.

### 4.10 Admin (phase 2 UI; the underlying settings exist from phase 1 via config)
- FR-D1 Users & invites; deactivate a user (since M23 this also ends all of
  the account's sessions, browser and device, FR-N1). Since M22 also a user's password
  reset link (copied or emailed), an invite sent by email, and the email
  configuration's status with a test message (FR-E1, FR-E3).
- FR-D2 Acquisition rules (groups, resolution, N), retention (G, D), subtitle
  and audio language preferences. The per-show group/resolution overrides of
  FR-A3 are listed here too, and editable: change or remove one from the rules
  tab, add one from the show's own page (M16, owner 2026-09-18). **Batch
  fallback for finished shows** (`batch_fallback`, default on, M16, owner
  2026-09-18) is edited here as well: it is the one switch that turns FR-A4's
  batch exception (FR-A11) off, and with it off such an episode waits for a
  single instead — no new pack is taken and no further file is enabled in one
  Arc already has, while a pack already downloading finishes the episodes it
  was taken for. **Idle small copies** (`offline_idle_days`, default 7, M19)
  are edited here too (FR-T7), and so are the two trip rules (FR-A12, M19):
  `trip_max_episodes` (default 50, 1..50) and `trip_copy_days` (default 14,
  at least 1), and `trip_pack_min_seeders` (default 10, 1..500 — the fewest
  Nyaa seeders a pack needs before a trip prefers it to singles; FR-A4,
  owner incident 2026-10-06). The small copy's encode settings (FR-P6:
  `OFFLINE_CODEC`, `OFFLINE_HEIGHT`, `OFFLINE_CRF`, `OFFLINE_PRESET`,
  `OFFLINE_AUDIO_BITRATE`) are the operator's, in the environment, like the
  transcode's. M20 (owner 2026-10-13) adds two more: `watched_grace_hours` (default 6, 0..168, 0 = at the next
  hourly sweep) — the grace in hours after the last completion before a
  watched episode's files are deleted (FR-T1 as revised by M20 T8); and
  `min_seeders_warn` (default 3, 0..100, 0 = never) — below this many seeders
  a fetch warns on the show (FR-A16, written with M20 T9). Three more (owner
  2026-10-20):
  - `batch_prefer_ratio` (default 3, 0..20, 0 = never prefer a batch over a
    single) — on a finished show, a season pack whose seeders are at least
    this many times the chosen single's (and at least 4) is taken file by file
    instead of the single (FR-A4, FR-A11).
  - `slow_swarm_seeders` (default 20, 0..500, 0 = never) — a show whose newest
    fetched release recorded fewer seeders than this is "thinly seeded" (FR-A1).
  - `look_ahead_slow` (default 3, 0..10) — how many episodes ahead Arc keeps
    for a thinly seeded show instead of `look_ahead_n` (FR-A1).
  M21 (owner 2026-11-03) adds two more:
  - `demand_max_open` (default 3, 0..20, 0 = no cap) — how many demands
    (FR-A14) a user may have open at once.
  - `batch_sweep_dry_run` (bool, default on) — while on, FR-T1's leftover
    sweep only logs what it would delete.
  M22 (owner 2026-12-25) adds one more:
  - `keep_max_open` (default 5, 0..20, 0 = no cap) — how many kept episodes
    (FR-A17) a user may have open at once, counted apart from
    `demand_max_open`.
- FR-D3 Job queue view with retry/cancel; qBittorrent status; disk usage.
  Since M22 the job view is FR-D6's full control.
- FR-D4 Match-review queue across all users. Since M21 it also lists the
  season packs waiting for a person's file pick (FR-A4), with a count in the
  same summary.
- FR-D5 **Retired 2026-11-03 (owner), removed in M21.** Arc is used only by
  its owner: the demo account (M16) was deleted from production on
  2026-10-15, and M21 (T9, 2026-11-04) removed the `users.is_demo` flag,
  every refusal and branch that read it, its toggle on the admin Users tab,
  the `--demo` option of `arc.cli demo-list` (the command stays, for seeding
  lists), and the **How Arc works** page with its nav entry and Watch Now
  strip.
  `/api/auth/me` keeps answering `is_demo: false` for one release, so an
  installed app still running an older client does not reject the answer.
  Until M21 the flag refused file downloads, small copies, trips, pins,
  device reports and manual release choice, and showed How Arc works.
- FR-D6 **Full job control** (M22, owner 2026-12-25: "i wanna be able to
  have full control on everything, start a waiting job, stop a job that is
  stuck, and so on"). For an admin, on the Admin jobs tab:
  1. **Every job type has a policy** the API and the worker share: a label,
     a group, whether a running job of that type may be **interrupted**,
     whether the type may be **paused** (and the warning shown before
     pausing it), whether it is **recurring** (and its schedule), and
     whether it may be **queued by hand**. A test holds every registered
     type to having one.
  2. **A waiting job**: **Run now** makes it due at once and puts it at the
     front of its priority (it never bypasses a pause), and **Cancel** ends
     it as before.
  3. **A running job: Stop.** For a type that may be interrupted, the worker
     is asked to stop it, notices within a few seconds, interrupts it, runs
     the type's cleanup, and ends it `cancelled` with "Stopped by an admin
     (<email>) at <time>". The cleanup per type: a remux or transcode leaves
     the episode `failed` with "Stopped by an admin" (or `ready` if a valid
     rendition is already on disk) and its ffmpeg is killed with its whole
     process group; a small-copy encode marks the copy failed, so the device
     offers Try again and a trip's copy follows its redo path; a live remux
     is refused and its live directory removed, the episode left
     downloading; every other interruptible type is rolled back. **Retry**
     (existing) then runs it again from scratch. A type whose interruption
     could leave the world half-changed is **never** interrupted and Stop is
     refused with the reason: a MyAnimeList write (an interrupt between the
     write and its log row would break FR-M5 and FR-M7), a release search
     (it adds a torrent before it commits), the qBittorrent changes (they act
     outside Arc and take seconds) and the qBittorrent poll (it deletes,
     rechecks, stops and starts torrents before it commits), a MyAnimeList
     list import (a token refresh it makes is saved only when it finishes,
     and MyAnimeList rotates the refresh token, so an interrupt would lose
     the new token and force the user to link again), and the deletes
     (`delete_episode_files`, the retention sweep, a trip's release,
     `offline_settle`), which remove files before writing the rows. Stop on
     a running job of such a type is refused with the reason, but the
     request is kept, so the job may be released once it has gone
     unanswered for 60 seconds (item 4). A stop that arrives after the job
     has finished changes nothing, and an admin's stop is never undone by a
     worker restart or shutdown: such a job ends `cancelled` and its cleanup
     runs.
  4. **A stuck job: Release.** A running job whose worker has stopped
     beating, or whose stop has gone unanswered for 60 seconds, may be
     released — put back in the queue or cancelled — with a warning, and a
     typed confirmation, that if the worker is in fact alive the job may run
     twice (handlers are idempotent) — for a type that is never interrupted,
     that the old run may still complete its step outside Arc, so Cancel is
     the safe choice. This is the only way to end a stuck job of a type that
     is never interrupted. Release is refused otherwise. A job released with
     Cancel gets its type's stop cleanup from the worker, so an episode it
     was preparing becomes retryable without a restart.
  5. **Recurring tasks**: a panel lists each scheduled task with its last
     run (status and time) and its next run, and **Run now** queues one
     immediately (deduplicated with a waiting one). Running a task by hand
     never widens acquisition: it changes when a job runs, never what it
     does — `compute_wants` run by hand computes exactly the scheduled rule,
     and a release search still re-checks that somebody wants the episode,
     and the pause and storage hold, before doing anything.
  6. **Pause a job type**: while paused no new job of that type starts
     (running ones finish); the pause is stored, so it survives a restart;
     the Admin header shows a chip naming the paused types, and the summary
     lists them. Before pausing, the type's warning is shown — for example
     `poll_qbit` "finished downloads are not picked up, stalled torrents are
     not given up, and finished torrents may keep seeding", `compute_wants`
     "downloads nobody wants any more keep downloading, and nothing new is
     asked for", `mal_push` "MyAnimeList writes wait", and the remux and
     transcode types "nothing new becomes playable". Run now on a paused
     type is refused.
  7. **Job detail**: a drawer per job with its payload, stage and progress,
     attempts, timestamps, stop and release information, the full last
     error, and the job's **last 50 log lines** (at most 4 KB, kept when the
     run did not end `done` or logged a warning; shown in the detail only,
     never in the list).
  8. **Filters**: by type, by status, and **stuck** (running with a stop
     pending, or holding its lock for over 30 minutes while the worker's
     heartbeat is stale).
  9. **Queueing by hand is narrowed** to the recurring tasks plus the test
     types (`noop`, `fail_once`); any other type is refused with "not a job
     that can be queued by hand" — until M22 an admin could queue any type,
     including a file deletion or a MyAnimeList write.

### 4.11 Accounts and email (M22)
- FR-E1 **Email for account events only** (M22, owner 2026-12-25: "password
  reset with email, we might need to install an smtp server"; the M17 line of
  2026-09-18 had already fixed its scope). Arc sends email for exactly four
  things: a password reset link (FR-E2, FR-E3), an invite (FR-E3), "your
  password was changed" (FR-E2, FR-E4) and an admin's test message. **Never**
  an episode notification — ready, failed or otherwise; those stay in the app
  (FR-W6, §8), and the only episode notification Arc sends at all is the
  native app's opt-in push for a ready episode (FR-N5), never email. Mail
  goes out over SMTP, configured only in the environment
  (host, port, user, password, sender, TLS mode — STARTTLS, implicit TLS or
  none — and a timeout); Arc uses no mail library beyond Python's own.
  Whether that SMTP server is a relay or one Arc's host runs is open (§9) and
  changes nothing in Arc. Each email is a background job, so a failed send is
  retried and shows in the jobs view (FR-D6); bodies are plain text. With
  email **not configured**, nothing breaks: the forgot-password form is not
  offered (Login says "Forgot your password? Ask the admin for a reset
  link."), the admin's "email it" choices are disabled with a sentence
  saying why, and invites are links as before. The Admin page shows whether
  email is configured (host, port, TLS mode and sender, never the password)
  and sends a test message to the admin's own address; a half-done
  configuration (a host with no sender, a user with no password, no TLS in
  production) is a startup warning.
- FR-E2 **Forgot password** (M22). "Forgot password?" on the sign-in page
  asks for an email address and **always** answers with the same sentence
  and the same status, whether or not an active account has that address —
  the work and the timing are the same either way, so the page reveals
  nothing. It is rate-limited per address and per network address. For an
  active account an email carries a link to `/reset-password/<token>`,
  valid for **60 minutes** (`PASSWORD_RESET_TTL_MINUTES`, counted from
  when the email is sent); asking again makes every earlier unused
  **self-service** link dead — never a link an admin made (FR-E3) — and
  asking again within 10 minutes of a link being emailed sends nothing and
  leaves that link alone. While email is not configured nothing is queued
  (the answer is still the same). The page shows the account's address and
  asks for a new password under the invite's password rule. On success the
  link is used up (single use, even under two presses at once), **every
  session of that user ends** (every device is signed out), this device is
  signed in, and the "your password was changed" email is sent. An expired,
  used or unknown link reads "This link has expired or was already used. Ask
  for a new one." The token is never stored except as a hash, never put in
  the job queue, and never written to a log (Arc's or the web server's); a
  send that is retried after a failure makes a fresh link, so the earlier
  undelivered one is dead.
- FR-E3 **Reset and invite by an admin** (M22). On the Users tab, per user,
  **Reset password** offers **Copy a link** — shown once, valid 24 hours by
  default (1..72) — or **Email it** (only while email is configured); the
  link opens FR-E2's page with FR-E2's effects. Not offered for a
  deactivated user. The tab shows when the user's last reset was sent. An
  invite bound to an address may be **emailed** instead of shown (while
  email is configured): the server sends the link and the admin never sees
  it; otherwise an invite is a link shown once, as before.
- FR-E4 **Change password while signed in** (M22; the orchestrator's call
  on the owner's delegation, revertible). The
  Account page, reached from the account sheet, asks for the current
  password and a new one. A wrong current password is refused and the form
  is rate-limited like sign-in. On success **every other session** of the
  user ends (this one stays) and, while email is configured, the "your
  password was changed" email is sent.

### 4.12 Native app (M23)

M23 (owner 2026-12-26) adds a native app for iPad and iPhone, built in
Swift and SwiftUI with Apple's own player (AVPlayer), and delivered to the
owner's devices through **private TestFlight** (internal testing only, no
App Store listing, no Beta App Review; a build expires after 90 days, so a
new one is uploaded at least that often). It runs on **iOS and iPadOS 26.0
or later** (the owner's iPad and iPhone run 27; 26 keeps the build working
on CI images that lag behind the newest Xcode). Its bundle id is
`dev.atomworks.arc` (the widget `dev.atomworks.arc.widget`, the App Group
`group.dev.atomworks.arc`); it shows on the Home Screen as "Arc", and its
App Store Connect record is "Arc Anime" because "Arc" is taken store-wide
(nobody sees that name outside TestFlight). A build is uploaded from the
build Mac on the owner's word, like a deploy, and never from GitHub
Actions. The app is another client of the same server: every rule below that
names an existing FR id means that requirement, unchanged; the app adds no
acquisition, list or MyAnimeList path of its own.

- FR-N1 **Device sign-in** (M23, owner 2026-12-26). The app signs in with
  email and password once and then holds a **device session**: a session of
  its own kind, labelled with the device's name, tied to the device's own
  id, lasting 180 days and sliding like a browser session
  (`DEVICE_SESSION_TTL_DAYS`). Sign-in is rate-limited like the web's and
  fails the same way, with the same words and the same timing, whether or
  not the account exists. Signing in again on the same device replaces that
  device's earlier session rather than adding one. The user's **signed-in
  devices** — kind, label, when signed in, when last seen, and which one is
  this — are listed on the web Account page and in the app's account sheet,
  and any of them can be **revoked** there; an admin can revoke a user's
  device from the Users tab (the admin's listing of a user's devices arrives
  with the web devices page, T14; until then an admin can revoke by handle
  through the API only). A revoked device is signed out on its next
  request; signing out in the app ends its session on the server; a password
  reset or change ends device sessions exactly as it ends browser sessions
  (FR-E2, FR-E4), and so does deactivating the account (FR-D1). The token's
  handling is §7.
- FR-N2 **What the app does, and what stays on the web** (M23, owner
  2026-12-26). The app does everything the installed web app does for a
  viewer today: Home (with the "Picked for you" rail), Show, the Player,
  Downloads, Schedule, My list, search, trips (FR-A12), keep (FR-A17),
  rewatch (FR-W7), list status changes, and mark and un-mark — each with
  the web's rules and the server's refusals. A tab bar on the iPhone and a
  sidebar on the iPad; the M22 look (§5). **Web-only**, linked from the
  app's account sheet to open in Safari: Admin, MyAnimeList connect, match
  Review, the Recommendations page, invites and password reset. The app
  writes the list or MyAnimeList only on the user's own tap, as the web does.
- FR-N3 **The app's player** (M23). The rules of §4.5 hold, with these as
  the app states them:
  1. **Subtitles above the controls** (FR-S11) on every Arc screen: the app
     draws text cues itself, above its own controls, with top-placed cues
     kept at the top; a burned-in picture is fitted above the bar as on the
     web. **The exception is a TV over AirPlay** (FR-N7): there the TV draws
     the subtitles and its own overlay, and Arc has no controls on it
     (owner 2026-12-26, as recommended).
  2. **Live streams** (FR-P8): while `/play` says the stream is live, the
     episode is measured by the server's expected duration, never by the
     player's figure, even when that looks final, and the reported duration
     is never 0 (FR-S3, FR-S4). A live stream starts at the resume position
     or the start, not at the download front.
  3. Progress is reported as on the web (every 10 s, on pause, on a settled
     seek, on leaving the app, on close); the server alone decides
     completion and rewatch (FR-S4, FR-W7). Made offline, it is kept and
     replayed later (FR-S8); nothing but the user's own playback, mark or
     un-mark ever creates such a record.
  4. **The Next countdown runs only to a ready episode** (FR-S5) and is not
     a press: it never demands. None runs at the end of a rewatch pass or a
     season.
  5. **Only an explicit Play press demands** (FR-A14). A link from the
     widget or a notification, a countdown, a background refresh or a
     prefetch never does: a not-ready episode opened that way shows the
     waiting view with its own Fetch button.
  6. Playback **pauses when the app leaves the screen**; it continues in the
     background only while it is playing on a TV over AirPlay (FR-N7).
- FR-N4 **Downloads in the app** (M23). FR-S9's per-episode copies,
  FR-A15's holdings and FR-A17's keep, with their contracts unchanged: the
  small copy first, the full-size file when the small one is unavailable or
  will not play, a keep sent only from a Download press on an episode the
  server lacks, holdings reported after every change and at least daily, a
  copy deleted by itself only after the server accepted this account's
  completion, and a trip's delivered episodes kept on the device that asked
  (FR-A12) without creating any want. Downloads continue **in the
  background**, one at a time in the order asked, resume after a dropped
  connection, and are checked against the server's size and SHA-256 before
  they count; a mismatch is a failed download and the file is removed. With
  no connection the app opens to Downloads and plays its copies. Records
  belong to the account that made them.
- FR-N5 **New-episode notifications** (M23, owner 2026-12-26: "New +
  asked-for"). The app may notify a user, **only on a device where they
  turned notifications on** in the app (off until then; the iOS permission
  prompt appears only at that moment), when:
  1. an episode of a show on their list as **watching** and not dormant
     (FR-A9) becomes ready for the first time, aired within the last 14
     days and not already watched by them — "New episode"; or
  2. an episode they **pressed play on** (an open demand, FR-A14) or asked
     to **keep** (FR-A17) becomes ready — "Ready to play".
  **Never** for a backlog look-ahead episode, a re-encode or re-remux of an
  episode already ready, an episode that was ready before the device turned
  notifications on, a failure (failures stay on Home, FR-W6), or another
  user's want. At most one notification per episode, kind and device. It is
  a banner with the show's title and the episode, **no sound**, grouped by
  show; tapping it opens the show with the episode highlighted and never
  starts playback or a demand. It carries ids and the title only — no user
  id, no path. Notifications go through Apple's push service (§9); with the
  server not configured for it they are simply off, and a configuration
  that is only partly set is a startup warning. Email never carries
  episode news (FR-E1, §8).
- FR-N6 **Home Screen widget** (M23, owner 2026-12-26). Small: the next
  episode (poster, show, episode number, a badge for ready, new or on this
  device). Medium: the next three. Large (iPad): Continue watching and
  Ready. It reads Home (`GET /api/home`, read only) with the device's own
  sign-in and, with no network or no sign-in, shows the last snapshot the
  app left; signing out empties it. A tap opens the show and **never
  demands**. Lock Screen and StandBy widgets and buttons inside the widget
  are out of scope (not chosen).
- FR-N7 **AirPlay** (M23, owner 2026-12-26: to an Apple TV). The player
  offers AirPlay; while an episode plays on a TV the phone or iPad shows
  "Playing on ⟨TV⟩" with Arc's controls, the TV shows the subtitles (FR-N3
  item 1's exception), progress keeps being reported by the same rules
  (FR-N3 items 2 and 3), and playback carries on with the phone locked or
  the app in the background (only for AirPlay). A copy on the device plays
  on the TV from the device. Arc sets no Now Playing information and handles
  no lock-screen or Control Center commands; iOS may still show its own
  default tile while AirPlaying. **How the TV is allowed to fetch a stream
  is settled by spike S3** on the owner's Apple TV: if the TV carries the
  app's session, nothing changes. If it does not, a short-lived media grant
  derived from a live device session is the **candidate**, and it needs the
  owner's explicit yes because it touches the "media routes require a
  session" rule (§9, open); until then the media routes require a session,
  as they always have.

## 5. Client pages

Since M22 every page is in the redesigned look (owner 2026-12-25, approved
from a mock): a near-black green ground (#0A0F0D) with raised surfaces
(#111916), one teal accent (#2FD6C3) for primary actions and progress, amber
(#F5C451) for things on their way and for warnings, Sora for headings and
Inter for text — **self-hosted, served from Arc's own origin, with no
third-party request** — a floating glass top bar, pill buttons, chips for
state, and rails of cards. The rows below say what each page holds.

| Page | Phase | Contents |
|---|---|---|
| Login / accept invite | 1 | Email + password; invite token flow. Since M22 a **Forgot password?** link (FR-E2), or, when email is not configured, the line "Forgot your password? Ask the admin for a reset link." |
| Forgot password / Reset password | 2 (M22) | Public. Forgot: one address field and always the same confirmation (FR-E2). Reset (`/reset-password/<token>`): the account's address, a new password under the invite's rule, then signed in; an expired or used link says "This link has expired or was already used. Ask for a new one." (FR-E2, FR-E3) |
| Account | 2 (M22) | Change password: current and new, other sessions signed out on success (FR-E4). Reached from the account sheet |
| Home | 1 | Since M22: a banner-height **hero for the viewer's next episode** — backdrop, kicker, title, chips for score, episode, length and state, a **Play** pill and a **Show page** pill — with a thumbnail strip of the next few that cross-fades the hero; with nothing to watch, the season recommendations take the hero (FR-W1). Above the hero, the viewer's **own** failures (FR-W6): a quiet row per broken episode or MyAnimeList write, each dismissable on its own and remembered in that browser, linking to the show page or the sync log; nothing when nothing is wrong. Then the rails: **Continue watching** (16:9 tiles with progress), **Ready to watch** (2:3 posters with a badge; a tile whose episode is not ready and not on the device opens the player with a demand — FR-A14, M20; a show in a rewatch pass reads its pass and its tiles say "Rewatch" — FR-W1, FR-W7, M21), **Airing this week** (a list, one availability chip per row — Ready, Arriving, Airs Fri 18:00, Watched — and never acquisition detail; FR-W1 as amended in M22), **Arriving now** (the episodes the viewer is waiting for, with animated progress bars and the counts of open demands and keeps against their caps — FR-W1, FR-A14, FR-A17), Catch up (behind on), and **Picked for you** (the season recommendations that were the hero until M22, and the way to Recommendations). The install hint is one line under the top bar (FR-U1); the TMDB line is in the footer. Until M22: a season-recommendations hero and the This week shelf |
| Schedule | 1 | Three days at a time, starting with today: a day-and-date bar ("Wed 17 Sep") with chevron arrows at both ends that walk the window through the Mon–Sun week a day at a time (arrow keys too, stopping at the week's ends); today carries an accent underline and a "Today" chip; roomy rows with the whole show name, the air time at 15px, the episode number and the "Since Spring 2026" caveat; a show the viewer follows carries a quiet accent left rule and "On your list" for a screen reader; prev/next season — a browsed season's bar carries weekday names alone, no dates and no today, because it is a set of weekday slots rather than this week; add-to-list actions; the unscheduled block |
| Search / add | 1 | AniList search, add to list in a status. This is also Browse (`/search`); since M22 it is opened from the top bar's pill search field rather than a nav entry of its own |
| Show | 1 | Since M22 a backdrop header with the poster, meta chips and the pill actions — Play next, list status, Rewatch, Prepare for a trip, Keep files — over the episode rows (number, thumbnail with progress, title, a sub-line, a state chip, a Play pill, the **Download** pill on every aired episode — FR-S9, FR-A17 — the ✕ that withdraws a demand, and a ⋯ overflow menu), and side cards: "On this device" (this show's local downloads), "Asked for on demand" (the viewer's demands and keeps on it) and "Next season" (the sequel). On a phone the side cards stack under the episodes. What each control does: cover, synopsis, list status + score controls, a **Keep files** toggle among the hero's actions that pins the show for the viewer (FR-T8, M20; pressed while pinned), and beside it a **Rewatch** toggle (pressed while a pass is open) with the badge "Rewatching · ep X / Y" and the line "Your list and MyAnimeList are left as they are." (FR-W7, M21), episode list with acquisition/prep state (a batch-backed episode shows its own file's percentage and says `from a batch` — FR-A7, FR-A11) and FR-W5's watched marks ("Unwatch" for Arc's own completion, a non-actionable "Watched" for one the list vouches for), play buttons (on **every aired** not-ready episode a **Play** button that fetches it on demand and opens the waiting player, with the hint "Arc fetches it now; it plays as it downloads, or when the file is complete for a season pack."; a demanded row reads "Fetching on request" with a ✕ that withdraws it; an un-aired row is inert; a refusal — paused, held, at the cap — is a sentence in place with no navigation — FR-A14, M20, M21; the hero's play is the first unwatched aired episode, demanded when not ready; the "Try episode 1" button is gone since M21, FR-A8), and on each aired episode the Keep offline button with its download state, beside the Watched control (FR-S9; on a not-ready episode it asks Arc to fetch it, FR-A17, M22; until M22 ready episodes only; no file link — FR-S7, owner 2026-10-05). **Prepare for a trip** beside the hero's actions and, while the viewer's trip on the show is active, the trip panel above the episodes; a trip episode's row says where the trip has it and its button follows the trip's phase; somebody else's trip-only episode reads "Not prepared for streaming" (FR-A12, FR-S9 item 8, M19). On an episode the viewer wants that has not arrived yet, a "⋯" menu with **Change release…**, and on the trip panel **Choose pack…** (FR-A13). An episode whose season pack waits for a person's file pick links to Review (FR-A4, M21). An episode whose live download has few seeders reads "Few seeders (2) — pin this show to keep it" under its title, with a **Pin** action (FR-A16, M20; the suggestion and the action are dropped once pinned). On a phone the state and the controls take a line of their own under the episode title. For an admin only, beside the episodes heading: **Release rules for this show** (M16) — a chip with a one-line summary of the override in force ("Overrides: SubsPlease · 720p") that opens an inline form for the preferred groups and the resolution, with Save and Clear |
| Player | 1 | HLS player (a downloaded episode plays from the device, online or not — FR-S9); gestures on the picture: on touch a tap shows or hides the controls and a double-tap toggles fullscreen, with play/pause on the bar's centre button (a tap never pauses), and with a mouse a click plays/pauses and a double-click toggles fullscreen; autoplay on load (muted fallback with a "Tap to unmute" pill), resume, progress reporting; subtitles on by default for a stream with a text track, and a **CC** button in the control bar (only then) that turns them off and on, remembered on the device (FR-S10, M20); the Keep offline icon button in the top bar, opposite the back button, with a short word beside it on a wide screen ("On this device", "42%", "Preparing" while the server makes the smaller copy) — FR-S9; a ✓/✕ mark-watched control; fullscreen asks the browser (standard, then Safari's prefixed request) and says when the window refuses it, pointing at Safari; a "Marked as watched" toast at the completion mark and an end-of-episode overlay (Next episode · Keep watching · Back to the show) with 1:30 left — FR-S5's two moments; Next is offered on a next episode that can be fetched on demand too; at a finished season's last episode the overlay and the Next glyph offer **Next season** (the sequel's episode 1, FR-S5 item 3). An episode on its way (FR-A14, M20) shows a waiting view — "Searching", "Downloading 43 %" with seeders, "Preparing" — that asks again every 3 s and becomes the player when it streams — since M21 for any aired episode, the player making the demand when `/play` says none was made, with the server's note for a pack ("plays when the file is complete"), "No release found yet; Arc looks again every day" for an episode with none, and a link to Review for a pack waiting for a file pick; a refused demand shows the server's sentence and no spinner, and at the cap lists the open demands with links (M21). At the end of a rewatch pass a toast says "Rewatch finished. Your list was left as it was." (FR-W7, M21). An episode still downloading plays as it arrives (FR-P8, M20 T7): the bar is the whole episode with the download front drawn on it, a seek past the front waits with "Downloading — 43 % · 12 seeders · will jump to 12:30", → and End stop at the front, "Few seeders" shows under 3, and the page asks again every 5 s until the download ends. A trip-only episode (`offline_only`, M19) plays from the device, or says "keep it offline first" with a link to Downloads; previous / next prefer downloaded episodes where the server's are not ready (FR-S9 item 8). **M22 chrome**: glass pills that fade and slide in and out with the controls; a top bar with back, the title, a rendition chip and the download button; the centre transport; a bottom block with the scrubber and the pills **Skip 1:25** (jumps 85 seconds ahead, shown during the first five minutes — Arc has no intro markers, so the pill says exactly what it does), Mark watched, CC, an **audio chip** naming the audio language (shown, not a control: choosing tracks stays out of scope, roadmap M17), a **Speed** menu (0.75 · 1 · 1.25 · 1.5 · 2, on this device only) and Fullscreen; the end card's "Next in 10 s" countdown when the media ends, only to a next episode that is ready — one that would have to be fetched is offered with Next and never demanded by the countdown (FR-S5); and subtitles always above the bar while it shows (FR-S11). The waiting view carries the Download button too (FR-A17). Skip, the audio chip and the speed menu are the orchestrator's calls on the owner's delegation (M22, revertible) |
| MAL link / sync log | 1 | Connect MAL, view write log, revert |
| Recommendations | 2 | Mood prompt, picks with argued cases, add-to-planned |
| Match review | 2 | Queue of unsure files with candidates and LLM suggestion. Since M21 a **Season packs** section (FR-A4): each pack waiting for a file pick with its show, the wanted episode and why, and its video files with the parser's reading of each — **This is episode N** on a file, and **Dismiss**; the show row and the waiting player link here |
| Admin | 2 | Since M22 the Jobs tab is FR-D6's full control (filters by type, status and stuck; per-row Run now, Cancel, Stop with a confirmation that names the cleanup, Release with the duplicate-run warning, and Retry, each only where the type's policy allows it and otherwise disabled with the reason; a Recurring panel with last and next run and Run now; pause toggles per type with their warnings; a detail drawer; a header chip naming paused types), and the Users tab has the per-user Reset password menu (copy a link or email it), the email status with a test message, and "Email it" on an invite (FR-E1, FR-E3). Users/invites, rules (including the per-show overrides, each editable and removable in its own row — M16; `demand_max_open` and `batch_sweep_dry_run` since M21, FR-D2), jobs, disk (Storage: usage, the pinned shows with their bytes and how many users pinned each, and the next sweep's preview with its reasons in hours or days plus the episodes a hold keeps — FR-T4, FR-T8, M20; the leftover pack files and their bytes — FR-T1, M21), review queue |
| My List | 2 (M15) | The viewer's list by status with season progress and airing state; the same data the Show page's list control edits |
| Downloads | 2 (M18) | The episodes kept on this device (FR-S9), from the device alone so it works with no network: show title, episode, size and progress per episode with which copy it is ("smaller copy" / "full size") and "Preparing on the server" for a copy the server is still making (M19), pause / resume / try again, delete with an in-page confirmation, storage used and allowed and whether it is persistent, and the device notes (downloads need Arc on screen; removing the app deletes them; a download outlives the server's copy; offline progress syncs on reconnect). A trip's episodes are one group, "Trip · show · N episodes · total size", with its counts and Cancel trip while active (M19, FR-S9 item 8). The switch **Remove episodes once watched** (per device, on by default) and, while it is on, a **Keep** toggle per row; a row reads "Watched · removing soon" or "Kept" (FR-S9 item 9, owner 2026-10-08). An episode Arc is still fetching for a keep reads "Arc is fetching it on the server" (FR-A17, M22). Reached from the top bar's downloads icon and the phone's Offline tab (M22; the account menu until then) and from the offline line on every page |

Navigation since M22 (the orchestrator's call on the owner's delegation,
2026-12-25, revertible; it replaces M15's toolbar of Watch Now, Browse and
Schedule with its four-tab phone bar and "More" sheet). On a wide screen a
**floating glass top bar** holds the logo (a link home), a **pill search
field** (it opens Search, which is also where Browse is reached; `/search`
stays), a **segmented nav** of **Home · Schedule · My list** with a light
pill that slides to the active item, a **downloads icon** (with a badge
while something is downloading) and the **avatar**, which opens the
**account sheet**: MyAnimeList, Recommendations, Review with its pending
count, Admin (admins only), Account (change password, FR-E4) and **Log
out**; for an admin the acquisition brake shows as an amber chip in the bar.
"Watch Now" is renamed **Home**. On a phone a compact top bar (logo, a
search button, the avatar) sits over a **floating pill tab bar** of **Home ·
Schedule · My list · Offline**; where the browser cannot keep files (FR-S9),
**Search** takes Offline's place. Log out is always reachable from the
account sheet, phone included.

Attribution: where a deployment has a TMDB key (FR-C6), the shell carries
TMDB's required line — "This product uses the TMDB API but is not endorsed or
certified by TMDB." — in the quiet footer under the Home shelves, beside the
API status. Text only; TMDB's terms offer the logo but do not require it. With
no key nothing of theirs is shown and the line is absent.

The client is responsive; primary target is desktop, but phone layout must be
usable for the home page and player. Every horizontal shelf must be scrollable
with a mouse as well as a trackpad or a thumb: it can be dragged, and hovering
it raises an arrow at each end that still has somewhere to go (owner,
2026-09-13).

**Motion** (M22, owner 2026-12-25: "dont forget to add animations to the
designed site, it can't be boring"). Arc moves: pages cross-fade with a
small rise when the route changes (the player excepted), the nav's active
pill slides, rails and cards enter in a short stagger, cards lift a little
under a pointer and press in under a finger or a click, progress bars grow
to their value and arriving episodes shimmer, the hero cross-fades between
items, and the player's chrome fades and slides. Three rules hold
everywhere: only **transform and opacity** are animated (nothing that
re-lays out the page); motion **never delays interaction** — nothing waits
for an animation to finish before it can be pressed, entrances stay within
about a third of a second, and content shown from a cached answer appears
at once rather than animating in on first paint; and a viewer whose system
asks for **reduced motion** gets none of it — every animation and
transition is off and anything driven by a timer does not start. It is
built with the **Motion library** (owner, 2026-12-25: "regarding motion-use
library", overruling the orchestrator's first CSS-only call) for what
benefits from it — the navigation pill's sliding indicator and the
hero's cross-fade, springs, entrances and exits,
gestures — with plain CSS transitions kept for simple hover and press
states.

- FR-U1 **Installable web app** (M18, owner 2026-10-04). On an iPad or an
  iPhone, Arc can be added to the Home Screen from Safari or Chrome and then
  opens full screen, without the browser's chrome, as "Arc" with an opaque
  icon. It turns with the device (no orientation lock), keeps its controls
  clear of the screen's rounded corners and home indicator, and its controls
  are usable by touch at tablet widths (44 px targets where they were
  smaller; the player's controls come back on a tap). Safari and Chrome users
  on iOS who have not installed it see one dismissable line on Home (under
  the top bar since M22; above Watch Now until then) saying how (Share → Add to Home Screen); nobody else sees it, and it never
  shows inside the installed app. A service worker keeps the app's own shell
  so a launch with no connection still opens, but it never caches or answers
  API data or video. A deploy never reloads a page in use: an online launch
  shows the new build, and the installed shell catches up on the following
  launch. **On iPad and iPhone the native app (§4.12, M23) replaces this
  installed web app** (owner 2026-12-25, designed 2026-12-26), while the web
  app stays for the Mac and for administration. Once M23's definition of
  done is met the iOS install line is **retired**: it no longer shows on
  iOS or iPadOS (it never showed anywhere else), the web app keeps working in
  Safari there, and it stays installable on the Mac. Before the owner
  deletes the installed web app from an iPad or iPhone it is opened online
  once, so anything it recorded offline (FR-S8) is sent first; its downloaded
  copies do not move to the native app (they are downloaded again there).

## 6. Episode lifecycle

```
not_wanted → wanted → searching → downloading → downloaded
   → matching → (review) → matched → preparing → ready
ready → (retention) → deleted → not_wanted
any of searching/downloading → unavailable (after retry window)
any of wanted/searching/unavailable → not_wanted (nobody wants this episode)
downloading → not_wanted (nobody wants this episode: the torrent and its
   partial files are removed from the client)
preparing → failed → (retry) → preparing
```

The last two are the same arrow either side of the point where bytes start
arriving. A want going away unwinds everything up to and including
`downloading`, because nothing has landed; from `downloaded` onwards the file
is retention's to measure and delete (FR-T1), so the episode is left where it
is and the grace period decides.

A **trip-only** episode (FR-A12) adds no state. It goes `… → matched` like
any other, and there, instead of a transcode, its small copy is made; once the
copy is ready its source is deleted and it takes the existing `matched →
not_wanted` edge, holding only the copy. A `matched` episode may therefore be
one that will never be `ready`, and a `not_wanted` one may hold a copy waiting
for a device. Cancelling a trip deletes a trip-only episode's landed bytes
through the same edge, without the grace period.

## 7. Non-functional requirements

- **Correctness of MAL writes** is the top priority: no write without a
  user-originated event, all writes logged and revertible.
- **Ahead-of-time readiness:** for an airing show a user follows, the episode
  should be `ready` within 2 h of a suitable release appearing on Nyaa, on
  the intended host hardware.
- **Security:** all API and media routes require a session; media URLs are
  not guessable without auth; secrets (MAL tokens, model API keys) stored
  encrypted at rest / in env; invite tokens single-use and expiring.
  Password reset tokens (M22, FR-E2, FR-E3) likewise: single use, expiring
  (60 minutes for a self-service link, 24 hours by default for an admin's),
  stored only as a hash, never in the job queue and never in a log; a reset
  ends every session of the user. "Forgot password?" answers identically for
  every address, so it cannot be used to learn who has an account.
  **Device tokens** (M23, FR-N1): a device session's token is shown to the
  app once, in the sign-in answer's body — never in a cookie, a URL or a
  log — and the server keeps only its hash, as for every session. The app
  keeps it in the iOS **Keychain** (shared with its widget, readable after
  the first unlock so background downloads can use it) and sends it as a
  bearer token; the player hands the same token to Apple's player as the
  session cookie. Only a device session's token is accepted as a bearer
  (a browser session's is refused that way), and a request authenticated by
  bearer never gets a cookie back. Sign-in refuses control characters in the
  address and the device label, and never echoes what was sent in a refusal.
  Any device session can be revoked by its
  user (and by an admin), and revoking it, signing out, or a password reset
  or change ends it on its next request along with anything tied to it (its
  notification registration, FR-N5). The cross-site check stays as it is:
  the app sends the server's own origin on every write, so writes are
  checked by `Origin` exactly as a browser's are. Media routes still require
  a session (FR-N7 on AirPlay).
- **Observability:** structured logs; every job records duration and outcome;
  admin page exposes queue depths.
- **Tests:** unit tests for the filename parser and matcher (with a corpus of
  real release names), the acquisition window logic, MAL sync rules (esp.
  "never write what I didn't change"), and retention; integration tests for
  the API with a test database; ffmpeg and qBittorrent mocked in CI.
- **Docs:** README with local run and deploy instructions; this spec and
  architecture.md kept current.

## 8. Out of scope (for now)

- Native mobile apps, except the native iPad and iPhone app of **M23**
  (§4.12; owner 2026-12-25, designed 2026-12-26; it replaces the installed
  web app on those devices, the web app staying for the Mac and admin; no
  Android app). An installable web app is in scope (FR-U1, owner
  2026-10-04).
- **AirPlay is in, from the native app only** (FR-N7, M23). Out (owner
  2026-12-26, offered and not chosen): Chromecast, picture-in-picture,
  lock-screen and Control Center controls and Now Playing information, and
  playback in the background except while AirPlaying (FR-N3 item 6). Lock
  Screen and StandBy widgets and buttons in the widget are out too (FR-N6).
- Downloading whole seasons or a general "download anything" UI. (FR-S9 is
  not that: it is a per-episode copy of a file Arc has already prepared for
  streaming. A trip, FR-A12, is not that either: it is the next X aired
  episodes of one show after the user's progress, at most 50 per trip, one
  active trip per show, asked for explicitly. Nor is FR-A13's manual release choice: it only
  redirects an episode or a trip the user has already asked for to another
  release, and a pack is still taken only for the user's wanted files. Nor is
  FR-A14's play on demand (owner 2026-11-03, M21; until then it fetched only
  inside the user's window): it fetches the one aired episode a user pressed
  play on, at most `demand_max_open` of them unfinished at once, and the
  windows that follow a play — a walk, a rewatch pass — are the ordinary
  next N of FR-A1, never a season. Nor is FR-A17's kept episode (M22): one
  aired episode a user asked to keep on a device, at most `keep_max_open`
  of them open at once.) A
  "save the MP4 to Files" link is out too (owner, 2026-10-05).
- ASS styling and positioning in the streamed rendition (M20 shows dialogue
  as plain WebVTT; only the burn-in fallback, FR-P7, and the small copy,
  FR-P6, keep the styling).
- Per-user private libraries.
- Non-anime media.
- Episode notifications by email remain out, and nothing tells a user an
  episode has failed except the app itself (FR-W6). Push from the native app
  for an episode that became ready is in scope since M23 (FR-N5: opt-in per
  device, no sound, never for backlog or a re-encode). Account email is in
  scope since M22 (FR-E1).

## 9. Open decisions

| Topic | Status | Notes |
|---|---|---|
| MAL API client id | **Done 2026-09-06** | Reused from the owner's AnimeTrack app. Still needed for M9: the client secret and Arc's redirect URL on the MAL app config. |
| Hosting provider / budget | **Decided 2026-09-08**, revised 2026-09-09 | Hetzner Cloud, one account, Arc in its own project: CPX22 (2 vCPU, 4 GB, 80 GB NVMe, Helsinki; the cheaper CX33 was out of stock) + 100 GB volume + IPv4 + backups ≈ $33/mo, plus a WireGuard VPN (~$5/mo) that only the torrent client uses. Public host `arc.atomworks.dev`. Seeding is disabled (stop on completion). Legitimate future products may share the account in separate projects; the VPN keeps torrent traffic off the host's IP. |
| Legal/ToS | Owner's call, mitigated | Copyright notices reach the host via swarm monitoring; mitigations chosen: no seeding, upload capped, qBittorrent bound to a VPN with a kill switch, Arc isolated in its own project. Notices, if any, are the owner's to answer. |
| Retention defaults G=7, D=21 | Provisional | Admin-configurable; revisit after use. |
| Subtitle language default | Provisional: English | Configurable. |
| Mail provider for account email (FR-E1) | **Decided 2026-12-25** (owner) | A **relay on port 587** with STARTTLS (Brevo, the owner's existing account, free tier), sending as `Arc <no-reply@atomworks.dev>` with the domain authenticated (DKIM, DMARC). Tested from the host on 2026-12-25: outbound ports 25 and 465 are blocked, 587 is open. Arc speaks SMTP from env only, so the choice changed no code; a mail server of Arc's own was not needed. |
| Webfont packaging (M22) | **Decided** (owner 2026-12-25: "use as many fonts as you want") | Inter and Sora, self-hosted, served same-origin, no third-party requests, brought in as `@fontsource-variable` packages (Latin subset); further families may be added the same way where the design calls for one. |
| Native iPad/iPhone app | **Decided 2026-12-25** (owner); **designed 2026-12-26** (owner's M23 answers) | A full native app for iPad and iPhone as **M23** (§4.12), replacing the installed web app on those devices (FR-U1); the web app stays for the Mac and admin; Audiosey is not part of it. Swift 6 + SwiftUI with AVPlayer, AVKit, URLSession, WidgetKit, UserNotifications, CryptoKit and Keychain Services; **no third-party packages** except Apple's `swift-openapi-generator` and `swift-openapi-runtime`, used to generate API **types only** from a schema the server exports (a server test fails when the committed copy is stale); app data as Codable JSON files, no SwiftData or SQLite. Minimum **iOS 26.0** (both of the owner's devices run 27). Bundle id `dev.atomworks.arc`, store record "Arc Anime". **Private TestFlight** (internal testing), uploaded from the build Mac on the owner's word, never from GitHub Actions; a GitHub `ios` CI job (macOS runner, simulator build and tests, no signing) runs only when `ios/` changes. Device sign-in 180 days, revocable (FR-N1); web-only pages as FR-N2; extras chosen: background downloads, AirPlay to an Apple TV, new-episode push, a Home Screen widget (FR-N4–FR-N7); picture-in-picture and lock-screen controls not chosen (§8). The orchestrator's calls on the plan's recommendations (reported for objection): the TV exception to FR-S11 (FR-N3), background audio only while AirPlaying (FR-N7), the widget fetching Home itself with the app's snapshot as fallback (FR-N6), retiring the iOS install line at the M23 DoD (FR-U1). |
| Push notifications (APNs, FR-N5) | **Decided 2026-12-26** (owner: "New + asked-for"; the server side as recommended, reported for objection) | Rules (a) watching, new and (b) demanded or kept, per FR-N5. Sent from the server straight to Apple's push service over HTTP/2 with **`httpx[http2]`** (the one new server dependency; the token-signing JWT uses the existing `cryptography`, no `pyjwt`). The Apple key reaches the server by env only — `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_TOPIC`, `APNS_PRIVATE_KEY_FILE` (the `.p8`, mounted read-only, never committed or pasted into a chat); none set means push is off, partly set is a startup warning. The key itself is the owner's to create in the Apple Developer portal. |
| AirPlay media grant (FR-N7) | **Open** (2026-12-26) — asked only if spike S3 fails | If the owner's Apple TV does not carry the app's session when it fetches a stream, the candidate is a **short-lived media grant**: an opaque path-scoped token (`/media/g/{grant}/{episode_id}/…`), stored hashed, tied to the calling device session and one episode, at most 8 h, issued only to a device session while AirPlay is active, redacted from logs. It would change the "media routes require a session" rule to "…or a short grant derived from a live session", so it needs the owner's explicit yes. The alternative is no AirPlay video for streamed episodes (screen mirroring only). Not decided; nothing in the spec relies on it. |
| Hardware transcoding | Open | Depends on host. Software x264 assumed, `fast` preset / CRF 19 / `-tune animation` since 2026-09-11 (~1.5–2× real time on 2 vCPU). |

## 10. Decision log

- 2026-09-05 — Stack: Python/FastAPI server, React/Vite/TS client, Postgres,
  qBittorrent sidecar, ffmpeg, a language model (Gemini free tier by default;
  Claude or OpenRouter selectable) for recs and match suggestions.
- 2026-09-05 — Multi-user from day one; shared library; per-user wants drive
  acquisition; email+password invite-only auth; admin role.
- 2026-09-05 — Every file is fully transcoded with subtitles burned in
  (owner prefers styling fidelity over transcode cost).
- 2026-09-05 — Acquisition window: next N unwatched (default 2); ranked
  release rules; qBittorrent via Web API.
- 2026-09-05 — MAL: import as baseline on link; auto-write at 90 % watched
  and on explicit state changes; full write log with revert.
- 2026-09-05 — Retention: delete when all interested users finished + G days;
  drop a user's want after D days unwatched.
- 2026-09-05 — Phase 1 pages: Home, Schedule, Show, Player, Search/add, MAL
  link. Phase 2: Recommendations, Match review, Admin.
- 2026-09-05 — Hosting deferred.
- 2026-09-06 — Catalogue fallback (FR-C6/C7): internal anime ids with
  AniList and MAL external ids; MAL official API as read-only secondary
  source when AniList is down; daily season pre-cache. Chosen after an
  all-day AniList outage; MAL official preferred over Jikan because it is
  first-party and its client id is needed for M9 anyway.
- 2026-09-06 — FR-A6 clarified: after the 14-day give-up, unavailable
  episodes are retried daily for as long as a want exists; a downloaded
  file rejected in review flags the episode unavailable.
- 2026-09-07 — FR-S4 clarified: completing an episode of an unlisted show
  adds it as Watching; un-marking never rolls back progress or MAL.
- 2026-09-08 — FR-T2 clarified after M10 review: the D window also runs
  from the user's last action on the show; wants that end because the show
  left watching/planned are dropped (not deleted) so the grace period is
  never skipped; revival needs an Arc-side action.
- 2026-09-11 — M15 sign-off (owner, on the built pages): Schedule joins the
  toolbar nav and the top of the phone "More" sheet (the four tabs stay as
  they are). Watch Now's hero stops being "continue watching" and becomes a
  cycling set of up to six season recommendations — at most two slides for the
  latest run's picks for shows airing this season or next, and the rest from
  unfollowed shows of the cached season, ranked by overlap with the viewer's
  top-three genres (weighted by list score) and then by how many people are
  watching, rather than filtered by genre, so the season is always represented
  even where the catalogue has not filled in its genres — with Add to list
  (planned) and Details on it, and hidden entirely when there is nothing to
  offer. Continue watching becomes the first shelf and "Up Next"
  narrows to ready-but-unstarted episodes as "Ready to watch". Presentation
  only: no endpoint, payload or behaviour changed.
- 2026-09-12 — Encoding stays faithful to the source: no denoise pass (owner),
  after a same-episode comparison with a denoised third-party encode; the
  smoother look there comes from removing Crunchyroll's compression noise.
- 2026-09-11 — M15.5 approved: the manami anime-offline-database (weekly
  import) becomes the first stop for search, matching and id mapping, and
  TMDB (via Fribb's anime-lists id map) enriches art, stills and credits —
  both as fallbacks behind AniList, ahead of MAL for art. Kitsu rejected for
  now. Reason: AniList suspended its API for three days this week.
- 2026-09-11 — M15 design accepted (Apple TV grammar, "quiet cinema"): toolbar
  navigation and avatar menu replace the sidebar; new My List page; Recs as a
  Browse button; phone bottom tab bar. Data extension approved so the design
  is not placeholders: key art (`cover_large_url`), staff credits and episode
  titles/stills from AniList. Cour selector, synopses and the "Brand" page are
  not shipped (no data / documentation only). Player subtitles chip dropped
  (subtitles are burned in).
- 2026-09-10 — M14 as built: admin panel (users/invites, validated rules editor,
  jobs with retry/cancel and worker heartbeat, storage with retention preview
  and per-episode delete/re-fetch, acquisition with qBittorrent status).
  Per-show override editing deferred to M16.
- 2026-09-10 — M13 as built: match suggestions (FR-L5) ride the FR-R7 provider
  chain, can be asked for on demand from the review page, and are stored on
  the file with model and confidence; a failed re-ask never replaces a good
  suggestion. Review UI (FR-L6) shipped with pending/ignored/auto-linked tabs.
- 2026-09-10 — FR-R6 continuations section and FR-R7 provider chain added;
  FR-R2 pool revised (popularity/score ranking, recap and continuation
  exclusions). Owner decisions after the live three-model comparison.
- 2026-09-10 — Recommendations ship on Gemini's free AI Studio tier through its
  OpenAI-compatible endpoint; Anthropic (Claude) and OpenRouter stay selectable
  via `RECS_PROVIDER`. Owner's call: zero cost for the demo, same feature set.
- 2026-09-09 — Host revised to CPX22 + 100 GB volume: the CX line is out of
  stock at Hetzner; CPX32 costs double for headroom Arc does not use.
- 2026-09-09 — Public host is `arc.atomworks.dev` (owner's umbrella domain on
  Cloudflare; Sector Watch will get its own domain).
- 2026-09-08 — Hosting decided: Hetzner CX33 + 250 GB volume in its own
  project on the owner's account, seeding off, torrent client behind a VPN
  (~€30/mo all in). AWS rejected on cost (~5× for this workload) and
  torrent AUP risk; home-tunnel rejected because the Mac would have to
  stay on.
- 2026-09-11 — M15 sign-off remarks 8 and 5. Search merges Arc's own cached
  rows in front of the live page (FR-C1), because the owner could not find a
  show Arc was downloading while AniList was disabled upstream; an upstream
  failure with local hits now answers 200 rather than 502. Transcode quality
  defaults raised from `veryfast`/CRF 20 to `fast`/CRF 19/`-tune animation`
  after the owner judged playback soft, and the three knobs plus an optional
  bitrate ceiling became settings.
- 2026-09-11 — M15 sign-off remark on Continue watching. The shelf lists any
  episode with an in-progress position, completed or not (FR-W1), so a rewatch
  left at the midpoint is offered; `completed` keeps every other meaning it
  had. Resume (FR-S2) no longer refuses a completed row either — its 10 s floor
  and 95 % ceiling are the whole rule.
- 2026-09-12 — Resume notice auto-hides after 5 s (owner).
- 2026-09-12 — TMDB attribution text in the shell: the required sentence sits
  in the Home footer next to the API status, shown only when the deployment has
  a `TMDB_API_KEY` (the server publishes `tmdb_enabled` on `/api/health`). The
  footer rather than the avatar menu or the "More" sheet because attribution
  should be visible without opening anything, and the quietest line on the page
  is the right loudness for a credit.
- 2026-09-12 — Offline-sourced records carry a quiet "via offline catalogue"
  caveat (owner).
- 2026-09-12 — M15.5 shipped: offline catalogue (manami + Fribb) is the first stop for search, matching, id mapping and season seeding; TMDB fills key art, stills and credits behind AniList. Fixture re-capture waits for AniList to lift its rate limit.
- 2026-09-12 — Airing sanity rule (owner): a FINISHED show's episodes have all
  aired whatever date they carry, and an episode dated after a higher-numbered
  one is marked estimated and aired with its neighbour (FR-C4, FR-C5). Derived
  only — the source's date is still stored and still shown.
- 2026-09-12 — Interactive AniList calls do not wait out a 429 (owner): a
  search or show page falls back to MAL/offline immediately rather than paying
  `Retry-After`, and a rate limit no longer stands AniList down for five
  minutes (FR-C6). Background jobs still wait.
- 2026-09-12 — "Try episode 1" (FR-A8, owner): acquisition gains one explicit
  exception to FR-A1. A user may ask for a show's first episode as a sample
  from the show page, with no list entry and therefore no MAL write, because
  deciding whether a show is worth adding is what the first episode is for;
  the alternative was adding it as planned and remembering to take it off
  again. Exactly one episode, never a season, and everything after the fetch —
  states, the D-day drop, retention — is an ordinary want's. Nothing else about
  the acquisition rules changes.
- 2026-09-12 — M16 scope (owner): failure banner shows a user their own failures only; the demo account and "How Arc works" framing are part of M16 and appear only on the demo account; the owner dogfoods for a few days first.
- 2026-09-13 — Production stalled after the MAL import (owner + orchestrator):
  414 wants at once, qBittorrent's 3 active-download slots held by dead
  2018 torrents, and a season batch (`Dagashi Kashi 2 - 01 ~ 12`) read as
  episode 1 and fully transcoded. Owner decisions: (1) batch releases
  (episode ranges, BATCH markers) are never picked; (2) stall handling — a
  torrent with no progress is removed, the episode goes `unavailable` on the
  retry schedule and that release is not chosen again; (3) **dormant
  imports** — a MAL import creates no wants by itself; a show fetches once
  the user touches it in Arc (status, progress, Play, Try), with airing
  imported shows as the exception; (4) a **per-user slot cap** K (default 5)
  on shows fetching at once, airing first then most recently updated, the
  rest visibly waiting; (5) a **storage guard** — acquisition holds itself
  when free space on the data volume is below an admin-set floor (default
  10 GB). The FR text for 3–5 is written with each change.
- 2026-09-13 — Hero art (owner): a new `backdrop_url` column, written only by
  the TMDB enrichment for every mapped show, is preferred by the 21:9 heroes
  and the 16:9 cards over AniList's 4.75:1 banner strip, which the design
  never shows as a picture. Chosen over letting TMDB overwrite `banner_url`
  because an AniList refresh would put the strip back. Also fixed the same
  day: the hero's aspect probe loaded lazily inside a 0×0 box and was never
  fetched, so even shows with a proper backdrop stayed on the blurred poster.
- 2026-09-13 — Stalls, cancels and the download queue (owner), the second half
  of the 2026-09-13 production entry above. (1) **Stall handling** (FR-A6): a
  torrent in `metaDL` past `STALL_METADATA_MINUTES` (60), or with no bytes — or
  a swarm the tracker says is empty — past `STALL_NO_BYTES_HOURS` (6), is
  removed from qBittorrent with its files and the episode goes `unavailable`
  onto the ordinary retry schedule. Both clocks measure the client's own
  `time_active`, not the age of Arc's row, and torrents stopped by a person or
  queued behind the download limit are never touched. (2) A release Arc
  has **already tried** is never chosen again, and a release with **no
  seeders** is rejected rather than merely ranked last. (3) A download **nobody
  wants any more** is cancelled: the torrent and its partial files go, and the
  episode returns to `not_wanted` (§6's new edge). Bytes that have landed stay
  retention's, an attempt somebody rejected in review keeps its own file, and
  the cancelled release may be chosen again — a change of mind must not cost
  an episode the best release on Nyaa. "Try episode 1" (FR-A8) cancels the
  same way when the user presses Cancel mid-download. (4) Arc now writes qBittorrent's **queue policy** as well as its
  seeding policy — queueing on, `QBIT_MAX_ACTIVE_DOWNLOADS` (8),
  `QBIT_MAX_ACTIVE_TORRENTS` (12), don't count slow torrents — because the
  limits the owner raised by hand on 2026-09-13 are exactly the ones a
  container restart loses.
- 2026-09-13 — **Dormant imports** (FR-A9, owner), the third of the 2026-09-13
  production decisions. A MyAnimeList import is a baseline (FR-M2), not a
  request, so a `watching`/`planned` entry it created generates no wants until
  the user has touched that show in Arc — a status, progress or score change, a
  completed episode, or a "try episode 1". The moment is stamped on
  `list_entries.activated_at` and is never cleared: activation does not expire,
  because a show somebody asked for in March is still a show they asked for. A
  **currently airing** show is the exception and keeps fetching whether or not
  it has been touched, because "the episode is there on the morning it airs" is
  the weekly use of Arc and a user whose whole list arrived by import should not
  have to press anything for it. **Play counts from the first progress report**,
  not from the completion: thirty seconds in is the user asking for the show,
  and waiting for 90 % would mean the next episode only started arriving after
  they had finished this one. Pressing play never *adds* a show to a list,
  though — FR-S4 keeps that at the completion. **"Try episode 1" (FR-A8) does
  not activate**: it writes its own want for exactly one episode, which is what
  was asked for, and activating would hand the show the whole N-episode window;
  by the same token it is no longer refused on a dormant `watching`/`planned`
  entry, because such an entry has no window and "the next episodes are fetched
  automatically" would be false. The migration backfills every entry that is
  Arc's own (`updated_by = 'arc'`) **or has never been pushed to MyAnimeList**
  (`mal_synced_at IS NULL`, which catches an Arc-made row a later import
  overwrote), so nothing anybody is watching stops; genuinely imported rows
  stay dormant, which is how production's 414 wants are shelved on the first
  reconciliation after the deploy — with their downloads cancelled and their
  landed bytes left to retention's grace. One shape no column can tell from an
  import survives — an Arc-made entry later changed on MAL *and* successfully
  pushed — and it costs one press of "Fetch this show". The alternative
  considered and rejected was a one-off "start from today" cutoff, which would
  have said nothing about the next import.
- 2026-09-13 — **Per-user slot cap** (FR-A10, owner), the fourth of the
  2026-09-13 production decisions, and the owner's answer to "dormant imports
  or a cap?" was **both**. Dormancy (FR-A9) stops an untouched import from
  asking for anything; the cap stops the activated half of a large list from
  asking for all of it on one afternoon — which is what one disk and
  qBittorrent's handful of download slots actually allow. K = 5 by default and
  0 means no cap. A show **occupies a slot** while the user has a live want on
  an episode that is not yet `ready`; a show whose wanted episodes have all
  arrived is waiting to be *watched*, holds nothing, and frees its slot for the
  next show — otherwise a user who let three episodes pile up would stop
  fetching everything else. Occupants keep their slot whatever K says, so
  lowering K cancels nothing and only stops new starts: throwing away bytes to
  obey an ordering would be the one thing a *limit* should not do. Free slots go
  to currently airing shows first (the weekly episode is the one a person
  notices missing) and then to the most recently touched entries. A show that
  has nothing to fetch competes for nothing. The shows over the cap say so on
  their own page — "Waiting for a slot — 5 of your 5 shows are fetching" — with
  no button, because unlike a dormant entry there is nothing the viewer could
  press that would be honest. A sample (FR-A8) neither occupies a slot nor is
  refused by one: one episode somebody asked to try is the smallest thing Arc
  does, so a sample may add one episode beyond the cap. Two states beside
  `ready` hold no slot either, both found in review: an episode FR-A6 has given
  up on (`unavailable`, retried daily — five unfindable shows would otherwise
  freeze a list for ever) and one whose transcode broke (`failed`, which needs
  an admin rather than a slot). And a show waiting for a slot takes **no part**
  in the reconciliation: every want it already holds is left exactly as it is,
  including one FR-T2 dropped, whose `dropped_at` is what retention measures
  the grace period from. A cap on how much is fetched at once decides nothing
  about retention — with the one exception that costs nothing: a live want on
  an episode the user has watched past is still deleted, because the completion
  is the anchor and a live want left behind would make the sweep skip an episode
  the cap had no business keeping.
- 2026-09-13 — **Storage guard** (FR-T6, owner), the fifth. Acquisition holds
  itself while free space on the data volume is under `min_free_gb` (default
  10, admin-editable beside G, D and N). A hold is deliberately narrower than
  the pause: reconciliation still runs, because everything it does when space
  is short — dropping wants, shelving rows, cancelling downloads nobody wants —
  *frees* space; ingest and transcodes still run, because finishing what has
  landed is how a source becomes deletable; only the starting stops, and
  `search_release` requeues itself exactly as it does while paused. Nobody
  presses it and nobody has to clear it, which is the whole difference from the
  pause: the next tick after retention frees room starts fetching again. A
  measurement that cannot be taken never holds.
- 2026-09-13 — Shelves scroll for mouse users (owner): drag-to-scroll with the
  mouse plus hover edge arrows on every shelf, chosen over turning the vertical
  wheel sideways, which would hijack page scrolling whenever the pointer rests
  on a shelf. Trackpad, touch and keyboard behaviour unchanged.
- 2026-09-13 — Watched state (owner, M16 batch 2): an episode counts as
  watched when its number is at or below the user's list progress OR the
  user has an Arc completion for it; the Show page's per-episode control
  reads "Watched" and offers "Unwatch"; the "New this week" shelf shows no
  acquisition state. A manual "mark watched" of episode N raises list
  progress to N (one MAL progress write, never lowering) and records no
  synthetic completion rows for 1…N-1 — but retention treats episodes at or
  below progress as watched by that user (anchored on the list entry's
  progress change), so their files are deleted on the same grace schedule
  as episodes watched in Arc. When progress reaches the episode count of a
  FINISHED show the entry becomes `completed` (one logged, user-originated
  status write to MAL); an airing show or one with an unknown count is
  never auto-completed; a completed show marked again stays completed. The
  FR text for all of this is **FR-W5**, with FR-S4, FR-W1, FR-W3 and FR-T1
  amended to point at it.
- 2026-09-13 — Watched state, second pass (owner, after the M16 batch-2
  review). Two revisions. (1) **Un-watch lowers progress**, superseding the
  2026-09-07 FR-S4 clarification: since FR-W5 derives the marks from list
  progress, clearing a completion row alone left the viewer no way to correct
  a mark at all — the tick stayed and the button did nothing. An explicit
  `DELETE …/watched` of episode N is a user-originated event and lowers
  progress to N−1 when the list stands at N, with one logged progress write
  (cause `manual`, carrying the previous value). It is the **only** path on
  which Arc lowers MyAnimeList's progress; the FR-M4 guard is unchanged and
  still refuses every *automatic* lowering, because the cause is recorded per
  queued row rather than per endpoint. Above the progress the un-mark clears
  the row alone; below it nothing moves, because a rollback there would claim
  something about the episodes in between that nobody said — so `watched_source`
  is `arc` (actionable) at or above the progress and `progress`
  (non-actionable, tooltip "Unwatch from the latest watched episode down")
  below it, one value rather than a separate `unwatchable` flag. The status is
  never rolled back: a show FR-W5 auto-completed stays completed, because
  "completed" is the user's word. (2) **Any status auto-completes** — `on_hold`
  and `dropped` flip to `completed` too when a finished show's count is
  reached, because finishing the last episode of a show you had dropped is the
  clearest statement anybody makes about a list entry.
- 2026-09-13 — **Schedule membership** (FR-C3, owner, M16 batch 2). The
  current week's grid is a calendar, not a season listing: it includes every
  `RELEASING` show with a known air time in that week, whatever `season` the
  catalogue tags it with, and a long-runner tagged with no season at all is
  the same case. Previous/next season views are unchanged — they are a
  catalogue browse, so they stay exactly the shows of the season being looked
  at. The season tag on the row is never rewritten; a show carried into the
  week says which season it started in ("Since Spring 2026") under its slot.
  A `RELEASING` show with no known air time anywhere is still listed as
  unscheduled on its own season's page, and is not carried in. Evidence: on
  production, That Time I Got Reincarnated as a Slime Season 4 is `RELEASING`
  with episode 23 airing Friday 2026-09-18 14:00 UTC, is tagged `SPRING 2026`
  (a two-cour show that started in spring), and was therefore missing from
  the Summer 2026 grid the owner reads. Home's "Catch up" and "New this week"
  were checked and needed no change — both are driven by the caller's list
  and the episodes' own dates, never by a season — and a test now pins that.
- 2026-09-13 — **The page updates itself** (FR-W1, FR-A7, owner, M16 batch 2).
  A signed-in tab learns about episode state changes for the shows that matter
  to it without a manual refresh: a "Ready to watch" tile appearing, a show
  page row flipping to Ready or Downloading, a still arriving. No push
  notifications and no sound — the page simply stays true, and there is no
  "live" indicator, because that would be a promise about something the spec
  deliberately treats as an improvement on latency rather than a guarantee.
  Polling remains the fallback: everything reachable this way is also
  reachable by asking again, so a stream that cannot connect costs a viewer
  seconds and nothing else. Mechanism in architecture.md §5.9.
- 2026-09-14 — **Matching robustness** (FR-A3, FR-A4, FR-A7, owner, M16 batch
  2: "failing on this matching is kinda embarrassing"). A day of production
  logs, not a code review, and six answers to the same shape of problem: Arc
  was asking Nyaa for names nobody writes. **Films, OVAs and one-episode
  specials** were asked for as "- 01" and are now asked for by name, and
  accepted as the one episode the catalogue holds for them; three of them had
  sat in "searching" for a day. **Symbols** a keyboard does not reach —
  `Yarichin☆Bitch-bu`, `Love Live! Superstar!!`, `Fate/Zero` — get a second,
  flattened form of the query, because Nyaa matches whole words and a star
  between two of them makes one word out of both. A **slash** was being read as
  a directory separator, so *Fate/Zero* parsed as a show called "Zero" and
  every release of it was rejected as the wrong show; which kind of slash it is
  is now the caller's answer rather than a guess. **Dubs** rank below every
  subbed release and are only taken for lack of anything else, which is the one
  rule here that changes what a user *gets* rather than what Arc finds: two
  shows were quietly delivered in English yesterday because the dub had the
  most seeders. Up to two **synonyms** earn a query of their own. And the show
  page now says **what the search actually did** — "6 forms, 0 results · next
  try 23:26" — because the honest answer to "it has said searching all day" is
  a number, not a spinner. The claims behind each form are written down in a
  query corpus of real cases (architecture.md §10) rather than in whichever
  unit test happened to find them. **Absolute episode numbering is deliberately
  not part of this** and remains its own item: a release numbered 40 of a
  two-season franchise needs the relation graph, and guessing at it means a
  wrong file rather than a missing one.
- 2026-09-17 — **The end of an episode is two moments** (FR-S5, owner, M16
  batch 3: "the overlay of the next episode at the completion pct mark isn't
  really good"). The overlay used to arrive with the completion at 90 %, which
  put a decision about the next episode on screen while two and a half minutes
  of this one were still running — and did it over a blacked-out picture. The
  two things are now separated by what they are for. The completion mark is
  Arc's bookkeeping and the viewer only needs a receipt, so it gets a quiet
  "Marked as watched" toast for four seconds with nothing to press and nothing
  to decide; a rewatch, whose completion is not new, gets silence. The *end* is
  the decision, and arrives with 1:30 left — a card offering the next episode
  when one is ready, "Keep watching" for the viewer who is not finished with
  this one (Escape says the same, and it holds for the rest of that playback),
  and the way back to the show. The video keeps playing underneath, nothing
  takes focus away from the playback shortcuts, and nothing auto-advances: the
  next episode is still a thing the viewer asks for. FR-S4's rule, the server's
  once-only completion and every MAL write behind it are untouched — this is
  what the client says about them, not when they happen.
- 2026-09-17 — **The schedule shows three days, not seven** (FR-C3, owner,
  M16 batch 3). Once the current week's grid started carrying every airing
  show — long-runners and two-cour carry-ins included (2026-09-13) — seven
  columns of the 1180px measure were 158px each, and a 158px column is a list
  of abbreviations rather than a schedule. The page now shows **today,
  tomorrow and the day after**, named with their dates ("Wed 17 Sep"), with
  chevron arrows at the ends of the day-and-date bar that walk the window
  through the same Monday–Sunday week the API already returns, one day at a
  time, stopping at its ends; left/right arrow keys do the same. Season
  prev/next is untouched — it is a different axis, and browsing Spring 2026 is
  not the same gesture as looking at Thursday. The room bought by three
  columns goes into the rows: the **whole** title, never clamped, the air time
  at 15px, a 56px key visual, the "Since Spring 2026" caveat where the server
  sends one. Today carries an accent underline and a "Today" chip; a show the
  viewer follows carries a quiet accent left rule and "On your list" for a
  screen reader — "a little highlight", not a badge. **Dates and today belong
  to the live season only**: a prev/next view is a catalogue browse, its grid
  is the shows of that season by weekday rather than a week, and printing this
  week's dates over Spring 2026's shows would be a claim about when they air.
  There the bar carries weekday names alone, nothing is marked today, and the
  window opens on Monday. Nothing about *which* shows are in the week changed.
- 2026-09-17 — **Ready to watch is about the file, and the week's tick is
  about the episode** (FR-W1, FR-W5, owner, M16 batch 3; both diagnosed on
  production). Two shelves on Watch Now were deriving an answer from a
  neighbour's data, and both were wrong in the same way — the neighbour's
  question had a clause theirs did not.
  (1) **Ready to watch** was the client filtering New this week for its ready,
  unstarted rows, so the shelf inherited "and it aired in the last seven days".
  One-Room TA finished airing on 2026-08-27 with two episodes ready, and Watch
  Now offered neither. The shelf is now its own server-side answer: ready file,
  show watching / planned / on hold, not started and not watched, any air date,
  newest file first. On hold is included here where New this week excludes it —
  a paused show is exactly the one "the file is here" might restart, and it
  costs one tile rather than a week of broadcasts.
  (2) **The This-week tick** was looked up by *show* in the same New this week
  list, which answers about that show's newest aired episode — so Friday's
  Slime slot, which names episode 23, drew "✓ Watched" from episode 22. The
  tick now belongs to the episode the tile names, and an appointment whose
  broadcast has not happened never carries one: the server answers FR-W5 for
  that episode only where it has already aired, and sends nothing at all
  otherwise.
  Also in the same pass: an episode row or card with **no still** falls back to
  the show's backdrop, then to its key visual framed in the 16:9 slot, instead
  of the striped placeholder — and the "No episode pictures for this show"
  caption is gone, because the fallback is a better answer than a sentence
  explaining an empty box. Stills come from TMDB alone, reached through the
  offline id map, so a show the map cannot reach (One-Room TA, AniList 205068)
  would have kept fourteen stripes for ever.
- 2026-09-17 — **Absolute episode numbering on sequels** (FR-A4, owner, M16
  batch 3, and the item deliberately held back from the 2026-09-14 matching
  pass). Some groups never restart the count: SubsPlease released *Jujutsu
  Kaisen* season two as `- 25` through `- 47` while AniList numbers that entry
  1–23, so `Jujutsu Kaisen S2 - 01` matched nothing and `Jujutsu Kaisen - 01`
  was season *one's* first episode. Both endings are bad and the second is the
  one the non-negotiables forbid, which is why this waited for its own item:
  "a release numbered 40 of a two-season franchise needs the relation graph,
  and guessing at it means a wrong file rather than a missing one."
  So it is not guessed. The offset is the **sum of the episode counts of the
  entry's `PREQUEL` chain**, walked through rows Arc has already cached, and
  the whole rule **declines** — leaving the entry exactly as it was before —
  the moment any part of that sum is unknown: a prequel that is not cached, one
  with no published episode count, one **still airing** (its total is a promise
  and an off-by-one lands inside its own band, where the season check is blind),
  two countable prequels at one hop (which of them the group was counting is the
  very thing that must not be inferred), a chain that loops or runs past ten. Films, OVAs and specials in the chain are
  skipped rather than counted, because no group counts *Jujutsu Kaisen 0* — an
  assumption, and written down as one.
  With an offset, two more query forms are asked (`Jujutsu Kaisen - 25` and the
  dashless `Jujutsu Kaisen 25`, behind the romaji short forms, because that is
  the shape the group that numbers this way writes), and a release carrying
  that number is accepted as the episode the catalogue numbers 1 — but only
  from a release that **names no season**, and never while a season-marked
  release for the same episode is in the same pool. An explicit answer beats an
  inferred one; `- 24`, season one's last, is still season one's last; and the
  chosen release's log line says `absolute numbering: release 25 = episode 1`,
  because a file named 25 landing in an episode row numbered 1 is the one pick
  nobody would otherwise be able to explain.
- 2026-09-17 — **Three corrections from the owner's own use** (FR-W1, FR-S1,
  FR-W3, owner, M16 batch 4).
  (1) **Continue watching must not offer an episode that is effectively
  finished.** It was listing episodes at 94 % — past the point at which Arc
  itself has recorded them as watched and told MyAnimeList so — because the
  shelf's end bound was 95 % or the last minute. It is now the completion mark
  (90 %) *or* three minutes left, whichever comes first, and the episode that
  takes its place is the next one under Ready to watch. Resuming into the last
  minutes is still allowed when the viewer asks for that episode themselves:
  what changed is what Arc *offers* unprompted.
  (2) **The player starts playing when the page loads.** Choosing the episode
  was the decision; a play button waiting to be found afterwards is a second
  one. The browser's autoplay policy is respected rather than fought: one
  audible attempt, one muted retry with a quiet "Tap to unmute" pill, and then
  the ordinary play button, with no error shown for a refusal that is the
  browser's prerogative.
  (3) **The mark-watched control says what pressing it does.** It was a tick
  that stayed a tick, so on a watched episode the only control on the bar with
  two states looked like an invitation to watch it again. It is now ✓ "Mark
  watched" before and ✕ "Mark unwatched" after. The exception is the one
  episode where there is nothing to press — watched because the list's progress
  has passed it (FR-W5) — which keeps the ✓ and the tooltip pointing at where
  the undo lives.
- 2026-09-18 — **The demo account** (FR-D5, owner, M16). Four decisions, in the
  owner's words. (1) *"A dedicated demo account, invite-created by the owner,
  that the professor — who does not know anime and has no MyAnimeList account —
  will log into."* (2) *"Arc knows it is the demo account through a new
  `users.is_demo` boolean column (NOT NULL, default false)."* (3) *"The demo
  list is seeded with the existing CLI (`python -m arc.cli demo-list`), which
  must grow enough to seed a plausible list."* (4) *"'How Arc works' lives as a
  top-nav entry (demo account only) plus a one-line dismissable first-visit
  strip on Watch Now (demo account only) pointing at it."*
  A column rather than a configured address, because which account is the
  professor's is a fact about the deployment and the database is where a
  deployment keeps facts — and because it has to be removable from the Users
  tab when the course ends. Presentation only, and deliberately: the page reads
  no per-user data and offers no action, so there is nothing for the flag to
  get wrong. The *route* is not gated even though the entry is, because a link
  that 404s for the person it was sent to is worse than a page one extra
  account can read. `demo-list` grew `--status`, `--progress` and `--demo`
  (one status group and one progress per invocation, because that is the shape
  of a plausible list) and a sibling `recs` command produces one recommendation
  run for an account through the same service `POST /api/recs/runs` uses — so
  every page of the demo account has content without anybody signing in as it.
  Nothing about acquisition, matching or MAL changed: a seeded entry goes
  through `set_list_entry` like any other, which is what stamps FR-A9's
  activation, and the demo account has no MAL link for a write to reach.
- 2026-09-18 — **Audio track choice prefers the original, not the first track**
  (FR-P2, owner, M16). In the owner's words: *"series default language is jap,
  and sub is en. if there is no jap and the default is korean so be it, but jap
  is preferred."* The order is therefore: the configured language (Japanese),
  then any track that is not an English dub with the muxer's default first,
  then the muxer's default, then the first track. Only the last rule is what
  Arc used to do after the first one failed, and it was wrong often enough to
  matter: a dual-audio release lists English first as often as not, so an
  episode whose original track was untagged — or whose original language is
  Korean or Chinese, which is most webtoon adaptations and every donghua — had
  the dub burned into the only rendition Arc keeps. "Not English" is a proxy
  for "the original" rather than a fact about the file, and it is the best one
  available from an ffprobe payload: the original audio of a show Arc acquires
  is essentially never English. An untagged (`und`) track counts as not
  English for the same reason. Subtitles are untouched (English text track,
  already correct), and so is acquisition, which has ranked English dubs below
  every subbed release since the FR-A3 amendment of 2026-09-14.
- 2026-09-18 — **Own failures on Watch Now** (FR-W6, owner's M16 scope line of
  2026-09-12, built today). Two kinds of failure reach the page a person
  actually opens: an episode they are waiting for that has stopped — FR-P4's
  broken transcode, FR-A6's "no release found" — and their own MyAnimeList
  writes that did not land (FR-M6). Until now both were only discoverable by
  going to look: the show page for the episode, the sync page for the write,
  and the owner's own fortnight of use is what turned "it is in the UI
  somewhere" into a requirement. Four decisions inside it. **A live want is the
  definition of "mine"**, rather than the list: a dropped want (FR-T2) is
  somebody who stopped waiting, and a broken episode nobody wants is an admin's
  business and not a user's. **The banner is quiet** — no colour on the strip,
  no icon, the reason in the muted voice — because an episode that cannot play
  is a fact, and shouting it does not fix it. **Dismissal is per failure, per
  account, in that browser**, with no server round trip and nothing written
  anywhere else: one reader's attention is not a property of the failure, which
  stays on the show page either way, and a "dismissed" column would have been a
  second source of truth about something the episode row already knows.
  **A failure that recurs comes back**: every row carries a key built from the
  episode, its state and the moment it changed, so FR-A6's daily retry mints a
  new row and yesterday's dismissal cannot hide today's news. Nothing global
  and nothing new in the database: the admin jobs tab (FR-D3) is still the
  whole-queue view, an admin gets the same page about their own shows as
  everybody else, and notifications stay out of scope (§8). (2026-12-26:
  failures are still never notified; M23's push is only for an episode
  becoming ready, FR-N5.)
- 2026-09-18 — **Per-show override editor** (FR-A3, FR-D2, owner, M16). The
  override the ranker has honoured since M6 became something the product can
  write. It lives in two places for one reason: the question it answers ("why
  does this show keep arriving from the wrong group?") is asked on the **show
  page**, which is also the only screen that knows which show is meant — so
  that is where an override is created, in a control no non-admin ever sees.
  Admin → Rules keeps the list and gains the two things one does to a rule that
  already exists, Edit and Remove; it deliberately has no "add", because adding
  needs a show picker and there is already a search page. Three smaller calls.
  **The groups field is comma-separated text** rather than the global list's
  ordered pills: an override is typically one group, and a box you can paste
  into beats three clicks for that. **An override that names neither field is a
  deletion**, so "back to the global rules" is one state rather than two — an
  empty stored row would appear in the admin table as a show not following the
  global rules while following them exactly. And **nothing is re-ranked**: like
  every other rule change, it applies to the next search and leaves anything
  already downloading alone.
- 2026-09-18 — **Nyaa is searched by group for a finished show** (FR-A4, owner,
  M16): *"the helper will compare sources to find the most optimal."* Arc used
  to see only the newest 75 matches of each query form, and for a show that
  finished years ago whose franchise kept going those 75 are the franchise:
  *Kimetsu no Yaiba* (2019) episode 10 was searched on production under seven
  forms, returned 91 merged results, and **none** of them was a season-one
  single — every item was season 4 or 5, an Infinity Castle rip, a remake or a
  batch, and all of them were correctly rejected. Episode 11 found exactly one
  acceptable release, a two-seeder unknown-group encode, and it died in the
  client. Nothing was wrong with the filter or the ranker; the pool was too
  shallow to hold the answer. The first attempt at this asked the feed for
  pages 2 and 3 — **the RSS endpoint ignores `p=` entirely** (pages 1, 2 and 3
  of a query are byte-identical; only the HTML listing paginates), so that was
  seventeen requests for the same 91 results. What does surface the old uploads
  is a narrower question, because Nyaa ANDs every word of a query: `Kimetsu no
  Yaiba - 10 HorribleSubs` returns 30 items, one of which is the episode at
  5–8 seeders. So a **`FINISHED`** entry whose ordinary forms left fewer than
  three acceptable candidates asks its top three forms again per group — the
  admin's `preferred_groups` first (per-show override included), then the three
  groups that have subtitled nearly every simulcast since 2013 — stopping at
  three candidates and under a twenty-request ceiling. An **airing** show is
  untouched and deliberately so: its weekly release is inside the newest 75,
  and six more requests would buy nothing. Depth was chosen over any change to
  the filter because the filter's 91 rejections were all correct.
- 2026-09-18 — **A transcode never occupies a worker slot it cannot encode in**
  (FR-P1, FR-P3, M16). Production runs two worker slots and one encoder; two
  queued transcodes took both slots, one encoded and the other waited 25
  minutes for it, so every short job — the `compute_wants` for the episode the
  owner had just finished, and the `mal_push` for it — waited too. The worker
  now refuses to *claim* a transcode while it already runs as many as the host
  allows, which leaves the free slot to the highest-priority other job.
  FR-P3's rule is unchanged: transcode priority is still how soon a user will
  reach the episode, and the queued encode keeps its place.
- 2026-09-18 — **The batch schema landed ahead of its behaviour.**
  `torrents.episode_id` is nullable with a `kind` column and a `CHECK` tying
  them, plus `save_path`/`total_size`/`wanted_bytes` and a `torrent_files`
  table, and the qBittorrent client gained the four calls a selective download
  needs (`torrents/files`, `torrents/filePrio`, `torrents/start`, and a
  multipart `torrents/add` that posts the `.torrent` itself, stopped). **No
  requirement changed yet**: nothing writes a batch row, `acceptable()` still
  rejects every batch by default, and singles take byte-identical paths. FR-A4's
  amendment and FR-A11 are written when the behaviour that needs them is.
- 2026-09-18 — **The batch search landed ahead of the batch download.**
  `nyaa.acceptable` can classify a batch instead of rejecting it, but only when
  asked (`batches=False` by default, so every existing caller, the whole query
  corpus and every current rejection are unchanged), and `search_for_episode`
  asks in exactly one place: a **`FINISHED`** entry, not a film, whose search
  ended with **no acceptable single at all**. Those candidates go in
  `Search.batches`, ordered by dub, then by how many of the show's wanted
  episodes the release covers, then by FR-A3's four rules; the client gained
  `torrent_file()` for the `.torrent` behind one of them. **No requirement
  changed yet**: nothing fetches a batch, nothing writes a batch row, and a
  candidate in a list is not a download. FR-A4's amendment and FR-A11 are
  written with the task that makes them true.
- 2026-09-18 — **A finished show with nothing but batches takes one, file by
  file** (FR-A4 amendment + **FR-A11**, FR-D2, owner, M16). The requirements the
  two entries above deferred are now written, because the behaviour that needs
  them exists: where a `FINISHED` entry's search ends with **no acceptable
  single at all**, `search_release` fetches the best covering pack's `.torrent`
  from Nyaa, adds it as a **file** and **stopped**, sets every file to priority
  0, sets the identified wanted files to 1, **reads the selection back and
  verifies it**, and only then starts the torrent. There is no instant at which
  an unwanted file is selected and the torrent is running, which is the whole of
  the byte guarantee and the reason the file is added rather than the magnet
  (`filePrio` is refused without metadata). A file is identified by the library
  parser on its own basename: creditless openings, extras, samples, fonts and
  `.nfo`s map to nothing, a file naming another show or another season is
  dropped, and **exactly one** file for the searched episode is required — zero
  or two and the pack is deleted from the client before it has fetched
  anything, the next candidate is tried, and with none left the episode keeps
  FR-A6's retry and ends "unavailable · only batch releases, and their files
  could not be identified". One batch serves several wants: the other episodes of the show
  somebody wants *and* the release's own name says it holds are selected in the
  same request, and a later episode attaches to a pack Arc already has for
  **zero** Nyaa requests; one that turns out not to be in the pack is left to
  its own search. Airing shows, films and one-episode entries take none of it,
  and `batch_fallback` (FR-D2, default on) turns the whole exception off — the
  attach included.
  The narrowing (2026-09-18) reaches the 2019 singles for many old shows; this
  is for the ones where there are none.
- 2026-09-18 — **The batch pick, after review** (FR-A4, FR-A11, FR-D2, M16).
  Five corrections, and each of them is a thing that would have gone wrong on
  production rather than a tidy-up. (1) The `torrents` row is now reserved
  **before** any file priority is written, so that of two searches racing on one
  pack the loser fails on its own insert instead of wiping the winner's
  selection — with the old order it would have turned every file of a started
  torrent back off and left an episode downloading nothing. (2) A file list the
  client cannot describe in full is refused rather than silently shortened: a
  dropped row was an index that never got turned off and never appeared in the
  read-back, so it would have downloaded unseen. (3) The pack is **stopped
  again** right after the add, because a client that already holds it — a crash
  after the start, an operator's own add — reports success whatever state it is
  running in. (4) The client has to confirm the **hash**, not just the success:
  everything after the add is keyed on a string that came out of a feed. (5) An
  episode that was only riding along and is not in the pack is dropped rather
  than refusing the pack, which is what FR-A4's "where *the* wanted episode's
  file cannot be identified" always said. Two things a user can see follow:
  a pack Arc could not read is **remembered** (so the fortnight's retries stop
  re-fetching it, and an episode that only ever *skipped* candidates keeps the
  ordinary "no acceptable release found" reason rather than claiming Arc read
  something), and `batch_fallback` now stops the **attach** as well as the pick
  — an admin who turns it off means "fetch no more of this", and enabling
  another file is fetching more, while a pack already downloading finishes the
  episodes it was taken for.
- 2026-09-18 — **A pack finishes one file at a time** (FR-A4, FR-A11, M16).
  The second half of the batch exception, and it needed no new requirement: an
  episode is complete when **its** file is, the pack is complete when every file
  Arc asked for is, and it is then stopped and kept so the next episode of the
  show is served from it for nothing — which is FR-A11 as written. What the
  build settles is what the words meant in the three places they were quiet. A
  pack that stalls or disappears gives up only the files that had **not**
  arrived: the episode whose file is already in the library keeps it — and, on
  the owner's call, so do the bytes. Giving up on a pack that has already handed
  a file over **stops** it instead of deleting it with its files, because one of
  its episodes can be playable while another's swarm dies, and deleting the lot
  would leave a file record pointing at nothing; those bytes are retention's to
  remove per episode. A pack is removed with its files when nothing it holds can
  be wanted again — every list entry for every show in it completed, dropped or
  gone, or nothing in it identifiable — and an **on-hold** entry is not that
  (owner): it means "fetch no more of this", which is a different question, and
  a paused viewer comes back to a stopped pack whose unwanted files are on
  nobody's disk. And a file an admin turns off in qBittorrent's own Web UI is
  left off, with a line in the log: Arc asking for those bytes again once a
  minute would be overruling a person about their own disk.
- 2026-09-18 — **Cancel, reject and retention on a shared pack** (FR-A4,
  FR-A11, FR-T1, FR-T3, M16). The third and last quiet corner of the batch
  exception, and every case in it has the same shape: the ending a single takes
  would delete a torrent several episodes share, **with its files**. So a
  batch-backed episode gives back its own file record and nothing else, and one
  job writes the new selection and decides the pack's fate. A **cancelled**
  want turns its file off and leaves the torrent exactly where it is — the pack
  is never marked cancelled, because that mark is an instruction to delete with
  files — and the file keeps the episode written on it, so changing your mind a
  minute later is served from the same pack with no search. **Retention**
  deletes the episode's own file and keeps the torrent, charges the episode its
  own bytes, and gives the claim back *before* unlinking, so a pack started
  again for another episode cannot re-fetch what was just removed; the pack is
  then kept, stopped or deleted by FR-A11's one rule, which is how sweeping the
  last file of a show nobody follows any more does end a pack's life. A file a
  person **rejects** in review is the one case where the record is cleared as
  well as turned off: the episode goes "unavailable · downloaded file was not
  this episode" exactly as a single's would, and clearing the episode off that
  file is the pack's version of what marking a single rejected does — the
  fortnight of retries must not be handed the identical file back every day.
- 2026-09-18 — **The poll reconciles a pack's selection, and two client states
  are a failure** (FR-A4, FR-A11, FR-A6, M16; reviewer, confirmed by the
  orchestrator). Two changes to what was written above, both of them because
  the earlier rule was about the case that looks the same and is not. **A file
  whose selection in the client disagrees with Arc's record — in either
  direction — is now written again**, with the warning kept. This supersedes
  "a file an admin turns off in the Web UI is left off": Arc cannot tell that
  admin apart from its own dropped instruction, and the dropped instruction is
  real — a re-selection queued while one is already running for the same pack is
  deduplicated away, so a want withdrawn in that second is never carried out and
  the running job writes the answer from before it. Left alone, the client and
  Arc's record disagree for ever, which means bytes nobody asked for arriving or
  an episode waiting on a file that will never be fetched. The poll settling it
  once a minute is what makes that self-correcting, and an admin who wants a
  file left alone has Arc's own controls for it. And **a download the torrent
  client itself reports as errored or as having lost its files is treated as a
  failed attempt**, immediately rather than after a waiting period: it takes
  FR-A6's ordinary retry and says so on the show page (FR-A7), because a
  different release may work where that one did not. This was always the right
  reading and is now reachable in an ordinary way — retention deleting one
  episode's file out of a pack that is still downloading others is exactly how a
  client ends up reporting missing files.
- 2026-09-18 — **A pack says so on the show page, and its percentage is its
  own file's** (FR-A7, FR-A11, FR-D3, M16). The last piece of the batch
  exception, and the only one a viewer meets. An episode being served out of a
  pack shows **its own file's** percentage: the pack can be 93 % done while this
  episode's file has barely started, and a bar reading the torrent's number
  would be measuring somebody else's episode. The release beside it is the
  *pack's* — its group, its title, its resolution, all true of twenty-six
  episodes — so the row adds `from a batch`, without which "[Judas] · 1080p" on
  episode 7 reads as a release of episode 7 and a bar that moves in a different
  direction from the torrent's reads as broken. A claim given back (cancelled,
  rejected, swept) stops answering for the episode at once. For an admin the
  same rule in the other direction: the qBittorrent panel says which rows are
  packs, reads a pack's null episode as "several" rather than "not linked", and
  reports the bytes Arc **asked for** — the payload figure is on no API at all,
  because it is not a number any rule, log or reservation in Arc may read
  (FR-A11), and a panel that showed 14.8 GB beside a 1.1 GB download would be
  the one place it leaked back in. The retention preview names the claims it
  would give back beside the bytes it would free, since "one file record
  released" is the part of a batch-backed deletion that is not bytes and is
  what stops the pack fetching the file again a minute later.
- 2026-09-18 — **The batch fallback had to ask for the pack** (FR-A4's
  amendment, M16; a correction of the same day, no requirement changed). The
  first build of the exception re-read the pool the numbered forms had already
  merged and claimed it cost no extra request. It cost none and found none:
  every query form carries the episode number, no batch release name carries
  one, and Nyaa matches whole words — so a numbered search's results hold no
  packs at all. Checked against the live feed: *One Week Friends* episode 3,
  16 results, **0** batches; *Chivalry of a Failed Knight*, 13 and 0; *Dagashi
  Kashi 2*, 10 and 0. The one case that looked like it worked, *Kimetsu no
  Yaiba* episode 10, matched only because `10` is a token of `1080p`. So a
  finished show with no single now asks up to **three** more queries with no
  number on them — the season-stripped title bare, that title with `BATCH`,
  and the english title with `BATCH` — deduplicated against the forms already
  asked, counted against the same twenty-request per-episode ceiling, and
  asked **last**, after the group narrowing has had the budget, because the
  narrowing is looking for a single and a single beats every pack. An airing
  show, a film and a search that found a single ask none of them.
- 2026-09-18 — **Docs sweep** (M16's last item; no requirement changed, only
  statements about the code reconciled with it). In this file: §1 now says the
  site *is* hosted, at `arc.atomworks.dev`, rather than that it will be; §2's
  match-review line no longer promises a scoping refinement in M14 that neither
  M14 nor M16 made — the queue is global, as FR-D4 says. §8's out-of-scope list
  and §9's open decisions are unchanged: nothing in them has been decided since
  they were last dated.
- 2026-10-04 — **The current schedule is date-exact** (FR-C3, owner: "the
  schedule should only show whats really playing that date. a show ended
  already or starting in the next weeks should not appear today"). The
  current view placed every show of the season on a *weekday* — a finished
  show on the weekday it used to air, an announced one on its premiere's
  weekday — so the first week of Fall 2026 was full of both. Each day of the
  current view is now one local date and lists only the shows with an episode
  airing on it; a finished show is only on the dates its episodes really
  aired (a finale this week stays on its date) and otherwise on none, while
  still listed as a show of the season for Browse and Watch Now; a show that
  has not started is listed beside the grid with its premiere date until that
  date is on screen. The API sends a `date` per day there (Monday of this
  week through six days after today, so on a Sunday "tomorrow" is next
  Monday, with next Monday's airings), `starts_on` on an upcoming show, and
  the season's finished shows in a separate `ended` list. Shows of any season
  airing on those dates are included, so next season's premiere in the
  turnover week is on its date. Watch Now's "This week" shelf takes today and
  the six dates after it. The prev/next season views are unchanged.
- 2026-10-04 (owner) — **Download a ready episode as a file** (FR-S7, M18
  step 1 of "download to device"). One MP4 per episode, built on the fly from
  the prepared HLS files (no re-encode, no extra storage), named from the show
  title and episode number, resumable via byte ranges and an ETag so the later
  in-app offline downloader can use the same route. Off for the demo account.
  §8's "download anything" exclusion stands; this downloads only what Arc has
  already prepared.
- 2026-10-04 — **Installable web app** (FR-U1, M18, owner). Native apps stay
  out of scope (§8), but the web client becomes installable: Add to Home
  Screen on an iPad or iPhone opens Arc full screen, with an install hint
  above Watch Now for iOS Safari and Chrome users who have not done it yet,
  touch-sized controls at tablet widths, and an app-shell-only service worker
  that never touches API data or video.
- 2026-10-04 (owner) — **Offline progress is kept and replayed** (FR-S8,
  M18 "in-app offline"). An on-device queue plus a batch sync endpoint;
  approved by the owner. The MAL non-negotiable holds because a replayed
  completion is the user's own watch completion and goes through the same
  user-originated path as the online report and the manual mark (one logged
  write carrying the previous value, never lowering); a replayed un-mark is
  the user's explicit un-mark through FR-S4's own rule. No second code path
  writes to MyAnimeList, and nothing automatic lowers progress.
- 2026-10-04 (owner) — **Downloads are off for the demo account** (FR-S7,
  FR-D5). The demo flag, until now presentation only, also refuses the
  episode download with a 403 and hides its control; streaming is unchanged.
  FR-D5 and architecture §4/§5b now say so.
- 2026-10-05 (owner) — **FR-S8 tightened after review; `watch_progress.
  unmarked_at` added.** The un-mark now records when it happened (a nullable
  timestamp, never moving backwards), and a replayed completion made at or
  before it is ignored: an offline rewatch, or a retried sync, can no longer
  re-complete an episode the user un-marked later. The player's exit report
  is never turned into a completion on the device. Transient server failures
  are retried rather than shown as permanent, long-failing records are shown,
  the device's clock skew is corrected and its timestamps held to the last
  30 days, the queue is ordered by the device's own sequence, and a queued
  mark shows "pending sync" on the show page. The MAL rule is unchanged:
  every replay still goes through the same user-originated path.
- 2026-10-05 (owner decisions of 2026-10-04) — **FR-S9, in-app offline
  episodes**, ported from Audiosey: "Keep offline" writes FR-S7's file into
  the browser's origin-private file system through a worker, 8 MB ranged
  pieces resumed from the file's own size, restarted from zero when the
  server's validator changes; the player plays a downloaded episode from the
  device, online or not; the app opens with no network on a remembered user
  and remembered pages; downloads are per account; a **Downloads** page joins
  §5. FR-S7's control is relabelled "Save file" so the two read apart. The
  service worker still never touches `/api` or `/media`.
- 2026-10-05 — **FR-S9 hardened after review.** A delete waits for the
  downloader to let go of the file, a new download never resumes from an
  unvouched file, leftovers are swept at launch; an evicted download is shown
  ("Removed by the device to free space") instead of vanishing; one window
  per episode download; a sign-out made offline is held and sent on the next
  launch or reconnect, and the app stays signed out until then; any session
  loss forgets the offline copies; remembered pages and posters are per
  account; no resume seek when no length is known. A device copy keeps
  playing after a server re-encode, with no hint yet.
- 2026-10-05 (owner) — **No "Save file" option; the offline button is on the
  player too.** "i dont want a save file option, not needed": the file link
  is removed from the show page (FR-S7's route and `download_url` stay — they
  feed Keep offline). Keep offline becomes one icon button (download glyph,
  progress ring, paused / failed / on-this-device states, an in-page menu with
  the size, Remove and Downloads) shared by the show page's episode rows and
  the player's top bar (FR-S9, §5). A download finishing mid-playback never
  swaps the player's source; the copy being played cannot be removed from the
  player.
- 2026-10-05 (owner) — **Keep offline takes the smaller copy** (FR-S9.7,
  M19 T2). The device asks for the server's small copy (FR-P6) and downloads
  it when ready; while the server makes it the button and the Downloads page
  read "Preparing on the server" (server percentage, asked every 20 s while
  on screen and on every return/reconnect; a tap stops waiting). It falls
  back to the full-size file when the source is gone, the copy is
  `unavailable`, or the device's player cannot play the copy's codecs; a
  failed copy offers Try again. The two copies are separate files on the
  device. The on-device menu and the Downloads page say which copy it is. A
  full-size copy already on a device stays; "Replace with the smaller copy"
  is left out (it needs two files per record while the new one downloads).
- 2026-10-05 (owner) — **The small offline copy, server side** (FR-P6 new;
  FR-P3, FR-S7, FR-T1, FR-T3, FR-D2, FR-D5 amended; FR-T7 new for the idle
  rule; M19 T1). The server makes a second, smaller MP4 of a ready episode on
  request — 720p at most and never upscaled, H.264 CRF 26 by default (HEVC by
  `OFFLINE_CODEC`), AAC 96k stereo, faststart, the rendition's own subtitle and
  audio tracks burned in after the scale — from the source it still holds; FR-S7's
  full-size file is the fallback once the source is gone. Copies queue behind
  every transcode and share `MAX_TRANSCODES` with them; a source is never deleted
  while a copy is being made from it; a copy goes with its episode, and a ready
  episode's copy nobody fetched for `offline_idle_days` (7) is deleted on its own.
  The demo account gets no copies. Measured on two of the owner's sources
  (120 s excerpts): 99 MB and 92 MB per 24 minutes in H.264, 80 MB in HEVC.
- 2026-10-06 (owner, after the server review) — **FR-S9.7: two more
  fallbacks and one automatic re-ask.** A server short of disk or with too
  many copies waiting sends the device to the full-size file, like a missing
  source. A small copy that vanishes from the server mid-download is asked
  for again by itself once (until a download next finishes), then reads
  "gone" with Try again.
- 2026-10-06 (owner, review of M19 T1) — **FR-P6 tightened.** A copy whose
  encode died reads "failed", not "preparing" for ever; a copy that fails its
  check is not retried (and is checked against the chosen tracks' length, not
  the container's, so a longer unused dub no longer fails every copy); new copy
  requests are refused while storage is held (409 `storage_held`) and past 10
  per user / 30 per host queued (429 `copy_queue_full`), the device falling
  back to the full-size file on both, trips exempt from the per-user count;
  no automatic re-encode when the copy settings change; the demo account is
  sent no copy state at all; a request and retention's deletion of the same
  episode are serialised, so a copy is never left on an episode that is gone.
- 2026-10-05 (owner) — **Trips, server side: data and acquisition** (FR-A12
  new; FR-A1, FR-A9, FR-A10, FR-P1, FR-P6, FR-T6, FR-D2, FR-D5, §6 and §8
  amended; M19 T3). "Prepare for a trip" takes the next X aired episodes
  after the user's progress (1..`trip_max_episodes`, 50; one active trip per
  user; refused for the demo account, while storage is held, and when nothing
  has aired) and wants them through the ordinary reconciler — never a slot,
  never a dormant entry woken, never a list or MyAnimeList write. An episode
  wanted only by trips is made into the small copy and never an HLS
  rendition; its source is deleted as soon as the copy is made, and it is not
  fetched again while the copy stands. Overlap with a user's window gets both.
  A normal want arriving on a trip-only episode prepares it for streaming (or
  fetches it again once its source is gone). Cancelling undoes everything at
  once; landed trip bytes go without the grace period. Delivery, expiry, the
  copy route's trip rule and the device side follow in T4–T6.
- 2026-10-06 (review of M19 T3) — **FR-A12 and FR-T7 tightened.** A trip
  leaves a show's own wants exactly as they were, a slot-capped show's
  included; a file that lands after its trip was cancelled is deleted rather
  than prepared for nobody; a cancelled trip's copy is never left behind; a
  copy a pending trip waits for is exempt from the idle rule and is re-made if
  it goes missing; an episode that is ready is never shown as "not prepared
  for streaming".
- 2026-10-06 (owner decision of 2026-10-05; M19 T5) — **A trip on a finished
  show prefers one pack** (FR-A4 and FR-A11 amended, FR-A12 cross-referenced).
  With at least `TRIP_BATCH_MIN` = 4 trip-only episodes of a finished show
  still to fetch and `batch_fallback` on, the search asks the three batch
  queries first and takes a pack whose file list holds at least
  `min(4, attachable trip episodes)` of them, else falls through to the
  ordinary single search inside the same request ceiling. Airing shows,
  non-trip searches and the switch off are unchanged.
- 2026-10-06 (M19 T4) — **Trips: delivery, settle, expiry** (FR-A12 and
  FR-T7 amended). A device confirms a trip copy it holds (idempotent), says
  when it deleted it, and may ask for a delivered or expired episode again
  while the trip is active. A trip-only episode's copy is served only to users
  whose trip holds it, and `/play` answers them "offline only". The copy of a
  non-ready episode goes an hour after the last confirmation once no trip
  waits for it, at expiry (14 days from when it was made; the trip's deadline
  if it never was), or on cancel; a trip with nothing waiting ends (finished,
  or expired if nothing was delivered). No new MAL or list write.
- 2026-10-06 (review of M19 T5) — **Trip packs tightened** (FR-A4, FR-A12).
  A pack read and declined by a trip's preferred pass is kept stopped for the
  same search's fallback rather than deleted and added again; what it holds is
  remembered for the show's other trip searches; a rangeless pack is not
  barred for not holding one episode; a preference needs at least two
  episodes to take along; trip searches of one show take packs in turn and
  every pack take re-checks its free riders under lock; a torrent sent to the
  back for a trip returns to the top once an episode of it is wanted for
  streaming; the row says how many pack forms were asked.
- 2026-10-06 (review of M19 T4) — **FR-A12 and FR-T7 tightened.** A late
  confirmation (cancelled trip, or expired on an ended trip) is recorded for
  the user's window but gives no right to fetch the copy; an expiry stops a
  download in progress by design; a deleted account's trip copies are
  cleaned up by the hourly sweep like any other copy nobody waits for.
- 2026-10-06 (M19 T6) — **Trips on the device** (FR-S9 item 8, §5 Show,
  Player and Downloads rows). Prepare for a trip and its panel on the show
  page, the auto-keep that downloads a trip's ready copies while Arc is open
  and confirms them, the release on delete, the Downloads group, and the
  player's offline-only states. Small calls: the stepper stops at 50 (the
  cap is an admin setting the client cannot read; a lower one is the
  server's sentence); default count 10; the estimate is 100 MB an episode;
  a trip episode deleted from the device is not fetched again until Ask
  again (remembered on the device).
- 2026-10-06 (M19 T6 follow-up) — FR-S9 item 8: the stepper's ceiling is
  the server's `trip_limits.max_episodes`; the device downloads a trip copy
  only from the URL the server sends on the trip episode; a kept trip
  episode the look-ahead reaches turns into an ordinary ready row; the panel
  says the server keeps each copy until the device has it. The Downloads
  rows put their buttons on a line of their own on a phone.
- 2026-10-06 (owner) — **FR-A1 and FR-A12: a delivered episode stays in the
  window; trips end at their last confirmation.** The window no longer skips
  an episode a device holds from a trip: an episode on the iPad may still be
  watched on the Mac, so inside the next N it is fetched and prepared for
  streaming like any other (the device copy is unaffected; "removed from the
  device" is trip bookkeeping only). An episode wanted by a trip and by a
  window keeps its source and its HLS rendition. A trip ends `finished` at the
  confirmation of its last episode, so the next can start at once; a copy a
  device fetched in the last ten minutes is not settled under it (ceiling six
  hours after the last confirmation). The show page sends the trip cap
  (`trip_limits.max_episodes`) to every caller, and each trip episode carries
  its copy's `url`.
- 2026-10-06 (owner incident: the first real trip stalled) — **FR-A4/FR-A12:
  trip packs must be well seeded; FR-L1: never index a file still
  downloading; FR-D2 gains `trip_pack_min_seeders`.** A trip prefers a pack
  only when Nyaa lists ≥ `trip_pack_min_seeders` (default 10, 1..500) seeders
  for it and the best acceptable single by FR-A3's ranking has fewer than 3×
  as many; otherwise the ordinary search runs. A trip pack that stalls having
  handed nothing off is deleted, its claims released, and its trip-only
  episodes go straight back to `wanted` with the pack's hash barred by its
  `stalled` row. The library scan no longer indexes files under a tracked
  torrent that has not finished them (decided from the torrent rows, since
  the client pre-allocates selected files at full size), and removes the
  pending, unlinked review rows an earlier scan made for such files; the
  operator command `prune-unfinished-media` does the same once by hand.
- 2026-10-06 (owner incident, follow-up) — **FR-A12: no thin pack for a trip
  by any route.** A trip-only search neither attaches to a held pack listed
  below `trip_pack_min_seeders` (or stopped before finishing) nor takes one as
  FR-A11's fallback; with only thin packs on offer it retries per FR-A6 and
  gives up with "only a thinly seeded pack".
- 2026-10-06 (owner request) — **FR-A13: manual release choice.** Every
  account but the demo may choose or change the release of an episode they
  want, or of their active trip: Arc's own candidates (same forms and budget
  as the automatic search, packs included, one live search a minute) with the
  reason Arc would not take each, or a pasted magnet / Nyaa link (nyaa.si and
  the configured Nyaa host only). The choice replaces the running download and
  goes through the existing add paths, a pack file by file (FR-A11). A chosen
  release is marked manual; the stall rule still applies and says so. §8: this
  is not a "download anything" UI. Show page (§5): "Change release…" in the
  episode row's menu and "Choose pack…" on the trip panel.
- 2026-10-06 (owner incident: `[SubsPlease] Mairimashita! Iruma-kun S2 - 01v2`
  went to review beside the right entry) — **FR-L2/FR-A4: numbered sequels.** A
  catalogue title ending in a bare 2–9 with a `PREQUEL` relation (and an
  episodic format) is season N of the base title, in the file matcher and in
  the Nyaa query builder and filter alike; a match through it scores like an
  explicit `S2` match. No `PREQUEL`, no reading: titles like *Mob Psycho 100*,
  *Steins;Gate 0* and an entry with no relations stored behave as before, and
  their unmatched files still go to review rather than to a guess (FR-L4). The
  same kink recorded for *Dagashi Kashi 2* on 2026-09-18 is closed by it.
- 2026-10-06 (owner incident: VARYG's `Welcome to Demon School Iruma kun
  S04E11 … (Mairimashita! Iruma-kun 2nd Season, …)` was fetched as episodes
  11-14 of *Mairimashita! Iruma-kun 2*) — **FR-L2/FR-A4: two season marks that
  disagree make a name ambiguous.** The parser no longer lets the later mark
  win: it withholds the season and reports the conflict; the Nyaa filter
  rejects the release ("names two seasons (4 and 2)", also shown in FR-A13's
  manual list) and the matcher sends such a file to review with the same
  sentence. Marks that agree (`S02E11` beside `2nd Season`) are season 2 as
  before.
- 2026-10-06 (owner incident: `Welcome.to.Demon.School.Iruma.kun.S04E11…VARYG.mkv`
  and its siblings S04E12–E16 were auto-linked to episodes 11–16 of
  *Mairimashita! Iruma-kun 2* by the download's prior) — **FR-L2: the prior
  does not cover a file naming another season.** The matcher no longer
  believes the prior for such a file and `match_file` sends it to review with
  "file names season N, the download expected season M", candidates kept.
  Agreeing or unmarked names link with the prior as before.
- 2026-10-07 (owner incident) — **FR-S9: a write the device refuses is a
  pause, never a failure, and a full device holds the queue.** On a 21-episode
  trip the iPad's disk filled while `estimate()` still said 4.7 GB of 32.4 GB;
  WebKit then failed every write with `InvalidStateError` (as it also does for
  a file handle closed when Arc leaves the screen), and each following episode
  failed on its first chunk. Now: re-open and retry once in the worker; once
  more on a fresh worker; then paused for space with the queue held and
  probed by writing on every nudge and trip tick. A `QuotaExceededError` is
  the same pause (the old `failed` / `quota` comes back paused). The trip
  card's room check caps the stepper by what the browser reports, said as an
  estimate.
- 2026-10-08 (owner) — **FR-S9 item 9: a watched copy leaves the device by
  itself.** Once the server has accepted the episode's completion (an online
  answer, or a replayed completion `applied`; never one still queued, never a
  `stale` one) the copy is removed through the ordinary delete — at launch,
  on the trip tick, hourly and after each sync that reached the server, never
  while the episode is open in the player. A per-device switch on Downloads
  (on by default) and a per-episode Keep exempt it. Client only.
- 2026-10-08 (owner incident: `[SubsPlease] Kikansha no Mahou wa Tokubetsu
  desu - 13`, fetched by the absolute rule for episode 1 of the *2nd Season*,
  went to review because its own prequel's "episode 13" sat within the
  ambiguity margin) — **FR-L4: a prequel's literal reading of the same number
  is not a competing show**, and a prior the absolute arithmetic agrees with
  is confirmed (no season penalty). No prior and no agreement: unchanged.
  Also: a literal episode past a **finished** show's count (`Scored.beyond_count`)
  never auto-links to it — review instead (it had auto-linked "episode 13" of
  a finished 12-episode season when the sequel's count was unknown).
- 2026-10-08 (owner, on an iPad: "Is there no continue watching from the
  same spot for local videos?") — **FR-S2 / FR-S9: resume opens at the newer
  of the server's and the device's last position**, online as well as
  offline. Before, an answered play request ignored the device's position, so
  progress watched offline and not yet synced resumed from the server's older
  spot. The play answer now says when the server's position was written
  (`resume_at`), and the newer write wins.
- 2026-10-08 (owner, from an iPad: "watched offline, came back online, no
  watch back in the Home Screen with time") — **FR-W1: Continue watching
  also lists an episode the viewer's device holds as a trip copy.** A
  trip-only episode is never ready on the server, and the shelf asked for
  ready, so a position synced from the plane never came back. Now ready **or**
  delivered to the viewer's device and not released; the card says "On this
  device". Ready to watch and Catch up are unchanged.
- 2026-10-08 (owner) — **FR-S9 item 9 catches up on completions made
  elsewhere.** The `watched` mark came only from a completion acknowledged
  live, so copies of episodes completed before the rule shipped, or on
  another device, never left. The device now asks the server (new read
  `GET /api/progress/completed`) at launch, sign-in and each reconnect / trip
  tick, at most every ten minutes, and marks a copy whose completion is no
  older than the copy (an older one is a rewatch download and stays).
- 2026-10-13 (owner, M20 T0) — **N defaults to 1** (FR-A1; the production row
  is migrated 2 → 1 only where it is still exactly 2, owner Q9), and FR-D2 /
  FR-T5 gain `watched_grace_hours` (6) and `min_seeders_warn` (3). Settings
  only; the halfway prefetch, delete-after-watching and the seeder warning land
  in M20 T4, T8 and T9.
- 2026-10-13 (owner, M20 T8) — **Delete after watching, pins, floor
  eviction.** FR-T1 rewritten: a watched episode's grace is
  `watched_grace_hours` (6) instead of G days; a drop and "nobody ever wanted
  it" keep G; every anchor's deadline must pass. Four holds keep an episode
  past its grace: a pin by anyone, a partial watch within D days, a play
  within the grace (at least 30 minutes; covers rewatches), an offline copy
  sent within 10 minutes (lapsing 6 hours after the deadline). A replayed offline completion carries
  the device's time, so the next sweep may delete at once (correct). New
  FR-T8 **Pin a show** ("Keep files", per user, any user's pin keeps the show;
  keeps source and rendition both — owner Q3; refused for the demo account —
  Q17). FR-T6: under the floor the sweep now also **evicts**, least recently
  watched first (the later of last play and last completion — a rewatch
  counts; orchestrator's call after review), ignoring grace and pins but never
  a live want, an encode, a copy being sent, a pending trip copy, a partial
  watch within 24 h or a play within 30 minutes, until a GiB above the floor
  (owner Q14). FR-T4: preview reasons in hours, the held episodes, the floor
  evictions while under the floor, and pinned bytes per show on the disk
  view. New table `show_pins`.
- 2026-10-13 (owner, M20 T4) — **Arc is a cache in front of the indexer
  rather than a collection** (§1), the owner's product decision. **FR-A1:
  halfway prefetch and the device skip; this reverses the 2026-10-06 call**
  that an episode a device holds from a trip is "not left out" of the window.
  Binge-watching trip copies on the iPad had the box re-fetch and re-encode
  episodes the iPad already held; now a delivered, unreleased trip copy, or a
  download the device reported in the last 14 days (new **FR-A15**), is
  skipped, without the window sliding past it. **New FR-A14 play on demand**
  for episodes the window covers (owner Q5), which bypasses the skip and the
  slot cap and never counts against K (FR-A10). FR-A12's "the device's copy
  does not change what the window wants" is reversed to match. FR-S4: crossing
  50 % triggers the reconciler; a replayed offline sample does too, which is
  how the window catches up on reconnect (owner Q1).
- 2026-10-13 (review of M20 T4) — **FR-A14 tightened**: a demanded want is
  re-checked against the covered set on every reconciliation (it ends when
  the episode leaves it, not only when watched past); an earlier demand no
  longer licenses another; a demanded trip episode outside the window stays
  the trip's; a held episode is demandable only inside the window's reach;
  *pending* outranks *offline only* on play; `next.fetchable` is measured on
  real progress, so it never promises a fetch a demand would refuse; a
  demand on a ready episode does nothing; the demo account may demand beyond
  its K (owner-approved). **FR-A1/FR-A10: the halfway prefetch is outside the
  slot cap**, like a sample (a small call, flagged to the owner). **FR-A15:**
  a report purges the user's expired rows, and at most 10 devices per user are
  kept (small call).
- 2026-10-13 (owner, M20 T2) — **Remux with text subtitles replaces burn-in
  as the way an episode is prepared** (FR-P1, FR-P2, FR-P3, FR-P4, FR-P5,
  FR-S1; new FR-P7). This **reverses the 2026-09-05 decision** "every file is
  fully transcoded with subtitles burned in (styling fidelity over transcode
  cost)": a burn-in encode was ~30 minutes of both CPUs per episode, a remux
  is ~20 s. ASS styling is given up for dialogue as WebVTT; burn-in stays only
  for sources that cannot be copied. **FR-S7's full-size file is refused for a
  rendition with a text track** (Q7): it would play without subtitles. §8 no
  longer excludes user-selectable subtitle tracks (the player's on/off lands in
  M20 T3).
- 2026-10-13 (M20 T3) — **Subtitles at play time** (new FR-S10; FR-S1, FR-S4,
  §5 Player). The CC button turns a remux's text track off and on; the choice
  is remembered per account on the device (no server state). No `C` shortcut:
  FR-S6 is unchanged until the owner asks for one. FR-S4's duration is the
  server's whenever the stream is live, never the media element's (a growing
  playlist would otherwise let 90 % of what has downloaded count as watched
  and write to MAL). `/play` carries `subtitles: {lang} | null`.
- 2026-10-13 (owner, M20 T9) — **The remembered release and the seeder
  warning.** FR-T3: retention removes a single from the client with its files
  but keeps its record, marked evicted, and the next want re-adds that release
  before any Nyaa search (FR-A6: the remembered release goes first). A re-fetch
  whose tracker reports an empty swarm is given up on after
  `REFETCH_DEAD_MINUTES` (15) of download time, not 6 hours, and a search is
  queued at once at the same priority instead of flagging the episode
  unavailable; a first fetch keeps the 6-hour rule. New FR-A16 **Seeder
  warning**: fewer than `min_seeders_warn` seeders on an episode's live
  download shows "Few seeders (2) — pin this show to keep it" on its row
  (FR-A7) with a Pin action, from Nyaa's count on a first fetch and the
  tracker's once scraped (owner Q16: both). FR-A11 unchanged. New column
  `torrents.evicted_at`. After review (same day, orchestrator's calls): only a
  finished release behind a non-failed episode is remembered; a pack Arc
  holds is asked before the remembered release; any stall of a re-fetch
  searches at once, and "nothing fetched" (no metadata, no bytes, dead swarm)
  is judged after 15 minutes, but a re-fetch with any progress keeps the
  first-fetch thresholds; remembered releases are forgotten after 180 days;
  packs' seeder counts follow the tracker too.
- 2026-10-13 (M20 T5) — **Device reporting and play on demand in the client**
  (FR-S9 item 10, FR-S5 item 2, FR-A14 "what the user sees", §5 Home, Show,
  Player). The device reports its unwatched downloads at launch, reconnect,
  download complete and delete (debounced, deduped for 10 minutes, waiting
  for the network when offline, never for the demo account). A not-ready
  episode the window covers has a Play button on its show-page row; Watch
  Now's tiles demand a not-ready episode; the player waits with "Searching",
  "Downloading 43 %" or "Preparing", polling every 3 seconds, and a refused
  demand (not in the window, paused, storage held) shows the server's
  sentence with no spinner. The end overlay offers Next on an episode that
  can be fetched on demand.
- 2026-10-13 (owner Q4, Q6, Q13, Q15; M20 T6) — **Playing while downloading**
  (new FR-P8; FR-A5, FR-A7, FR-L1, FR-L4, FR-S4). Every streaming single is
  added sequentially, first and last pieces first (trip-only singles are
  not); a demanded downloading single is switched to sequential and moved to
  the top. A demanded single whose video is MKV, whose head is copyable and
  whose in-flight name pre-matches this episode at the auto-link threshold
  with the download's prior is remuxed live into an EVENT playlist (fixed
  target duration 8 — native Safari keeps its seekable range three target
  durations behind the end — `EXT-X-START` at 0) and played up to the download
  front, counted from hash-checked pieces only; nothing is indexed before the
  download finishes (FR-L4's stated exception). The ordinary match then
  links the file and the remux adopts the live output when it was cut from
  that very file. The server refuses a completion on a non-ready episode
  whose reported duration is under 90 % of the expected one. Small calls made
  in the implementation (reported for objection): the pre-match gate also
  refuses a name whose own episode number differs from the downloaded one
  (stricter than the finished-file match, which trusts the prior for
  absolute numbering); a file of the download going to review stops the live
  stream being served; the live directory stays servable from "downloading"
  through "preparing" until the remux adopts it; a remux waits up to two
  minutes for a still-running live remux before remuxing the file itself.
  After review (same day): a live remux needs the header's duration and a
  file not behind hidden pad files; the play request no longer asks the
  matcher (the live remux does, and the request reports its answer); the
  stream is offered only once its first segment exists, and the show page's
  "playable" follows the same test; a restart catches up beside the stream it
  replaces; idle retries stop after twelve. And after the end-to-end check
  (same day): subtitles are written as the episode downloads, not only at its
  end; the stream's segment target is 8 s so Safari can seek close to the
  download; a finished live stream is adopted at once, and a still-running one
  is waited for at most 15 s (not two minutes); the stream's URLs keep
  answering across the adoption.
- 2026-10-13 (M20 T7) — **Playing while downloading, what the viewer sees**
  (new FR-P8 client part; FR-S2, FR-S6, §5 Player). While the episode
  downloads, the player is measured by the server's expected duration, starts
  at the resume or 0 rather than the download front, draws the front on the
  scrubber, makes a seek or resume past the front wait ("Downloading — 43 % ·
  12 seeders · will jump to 12:30") and jump when the front is 6 s past it,
  holds → and End to the front, says "Few seeders" under 3 (the
  `min_seeders_warn` default; the player does not see the setting), and asks
  `/play` every 5 s until the download ends or the episode is adopted, with no
  reload. Small calls, reported for objection: the line also shows when playback has
  caught up with the front; the few-seeders line is dismissable.
- 2026-10-13 (M20 T7, validation) — FR-P8 tightened: after adoption the
  expected duration still guards completion until the element's own is at
  least 90 % of it; a seek back from past Safari's range is made at once; a
  resume that waits is reported at its target; a target past the file's real
  end resolves to the end; a device copy shows no live UI; the front bar never
  moves backwards.
- 2026-10-18 — Touch tap toggles the controls and never pauses (owner, after
  the real-iPad check); mouse click unchanged.
- 2026-10-18 — Next season offered at a season's last episode (owner, after
  the real-iPad check): the sequel's episode 1, activating or adding the
  sequel's entry on press and demanding the episode (FR-A14); no special
  prefetch — an active sequel is already in the window.
- 2026-10-18 — Next season after review: the season ends at a stated count
  even on a finished show; only a TV / TV short / ONA sequel is offered
  (orchestrator's call); a sequel entry that is not watching or planned is
  never written by the press; "hasn't aired yet" for an unaired sequel.
- 2026-10-18 — Fullscreen stays the browser's element fullscreen with Arc's own
  chrome; no native player, no pseudo-fullscreen (owner, after the real-iPad
  check); a refusal is said, not swallowed.
- 2026-10-18 — Next season always offers the sequel's episode 1, never the
  user's next unwatched episode of it (owner: a rewatch would skip the season).
- 2026-10-18 — The installed web app on iPadOS 27 refuses element fullscreen
  (owner saw the refusal toast); fullscreen there needs Safari or a native
  shell — under consideration, no decision yet.
- 2026-10-20 — **Slow swarms** (owner, after Iruma-kun 3: 12-seeder singles
  took 39–126 minutes behind the Mullvad exit, which stays — no inbound
  peers by design — while the SubsPlease season pack had 76). FR-A4/FR-A11:
  on a finished show with `batch_fallback` on, a pack covering the episode
  with ≥ `batch_prefer_ratio` × (default 3) the chosen single's seeders and
  ≥ 4 is taken file by file instead of the single, at the preferred or
  fallback resolution as configured, never a dub over a subbed single, the
  trip pack floor still applying; the pack forms are asked beside the singles
  (≤ 3 cached requests); a pack that fails to start falls through to the
  single in the same run, and a range-less pack that misses the episode is
  not remembered as unreadable. 0 restores "a single always wins". FR-A6: a
  stalled pack retries its pending episodes at once (hash barred) unless
  chosen by hand. FR-A14/FR-P8: a demanded episode served by a pack waits for
  its file rather than streaming while downloading (orchestrator's call: 76
  seeders finish before 12 can stream; the owner may reverse). FR-A1: a show
  whose newest fetched release with a seeder figure recorded fewer than
  `slow_swarm_seeders` (20) keeps `max(look_ahead_n, look_ahead_slow)` (3)
  episodes ahead, derived at each `compute_wants` and stored nowhere; a
  downloading want above the user's progress is not cancelled merely because
  the window shrank (its row goes once the download ends; a searching want
  is), and N = 0 still stops everything. FR-D2: the three keys.
- 2026-10-28 (owner) — **Offline copies 1080p HEVC CRF 28** (FR-P6): the 720p H.264 CRF 26 copies were too soft on the iPad; measured 227 MB vs ≈254 MB per 24-minute SubsPlease episode, encode 3.8× longer; set on production by `OFFLINE_*`, defaults unchanged. **Copies of a trip can be re-made with the current settings and replace what the device holds** (FR-A12): an admin's `remake-copies` puts the trip's episodes whose copy was made otherwise back in the trip, and the device swaps its copy when the new one is offered — except an episode it already let go of, or one cancelled or expired.
- 2026-10-28 (owner, after review) — **Re-made trip copies, refined** (FR-A12): a confirmation of the copy from before a re-make leaves the episode waiting for the new one; the re-make covers the same episode in other users' active trips, restarts `trip_copy_days`, skips episodes the user has watched and copies a device is downloading at that moment (run again later), and judges a copy by its codec, height, quality and audio bitrate only. The device drops its old copy before fetching the new one (swaps run while online).
- 2026-10-28 (owner) — **Any number of active trips per user, one per show**
  (FR-A12, FR-S9 item 8 amended; "Let me start as many trips as I want,
  granted I have enough place in my iPad to store them"). The device's room is
  the limit, and it is shared by every trip: the show page's fit check sets
  aside what the other active trips still have to bring. The copy size
  estimate comes from the server (the median of its recent current-settings
  copies, 260 MB before there are any) rather than a constant in the client.
  A second trip on the same show is still refused (`trip_active`).
- 2026-10-29 (owner incident, trips 4 and 5) — **Pack hygiene** (FR-A11,
  FR-L1, M20.4): the library scan never indexes a file under a `batch/`
  directory no pack record names; a pack file the client calls complete but
  that is absent or empty on disk triggers a recheck and is fetched again
  (also for a pack already in `error`/`missingFiles`); a trip's sibling
  searches queue behind one another on the show's pack lock instead of
  deadlocking.
- 2026-10-29 (owner) — **Broken sources: redo a trip's copies** (FR-P6,
  FR-A12; trip 5's copies were encoded from half-downloaded pack files — one
  9.9 MB copy delivered, five failed, nothing able to start them again). An
  admin's `redo-copies --trip ID (--episodes N,N | --failed)` removes the
  chosen episodes' copies and sources, puts delivered ones back in the trip,
  and lets the trip fetch and copy them again. A copy whose **source** turned
  out broken (missing, unreadable, no length, or the copy shorter than it) is
  redone **automatically once** while a trip waits on it; a second failure
  stays failed, and encoder failures are never redone. The copy check refuses
  a source that reports no length instead of skipping the length check — a
  "Keep offline" request copy included, which is refused the same way and is
  never redone (no trip waits on it; the device takes the full-size file).
  Small calls made with it (orchestrator, after review): a redo leaves an
  episode whose download or preparation is still under way, or whose copy a
  device is fetching at that moment, for a later run; a single release that
  delivered a broken file is not fetched again — the next search picks
  another release — while a season pack's file is fetched again from the
  same pack; and a trip episode waiting for its re-fetched source shows
  searching or downloading on the device rather than a failure.
- 2026-10-29 — FR-A11: a pack the client holds stopped while a wanted file is
  still to fetch is started again by the poll (production torrent 112 sat
  stopped at 20 % after a start landed during the client's recheck).
- 2026-10-30 (owner) — FR-A12, FR-S9 item 8: a trip downloads to the device
  that started it. Other devices of the same user see it ("Kept on another
  device") but do not fetch it, and their confirmations, releases and
  "again" are refused; cancelling stays allowed from any device. A trip made
  before this records no device and is claimed by the first device that
  confirms a copy or asks again (the owner had several devices open on
  2026-10-29 and they fought over the same trip's copies).
- 2026-10-30 — FR-A12: the operator can assign or re-home a trip's device
  (`trip-device`); FR-S9 item 8: a trip reads "Checking this device…" until
  the device knows its id, Choose pack is only on this device's trip, and
  Downloads says when every trip listed is another device's.
- 2026-10-30 (owner) — FR-A12, FR-A15, FR-P6, FR-S9 item 10: a held copy is
  never destroyed, and "delivered" means verified (after episode 15 of trip 4
  was lost mid-flight). Copies carry a SHA-256; a confirmation with a hash or
  size that is not the copy's is refused; the server keeps a trip's small
  copy until its user watches the episode or the trip ends (about 260 MB per
  held episode); a delivered episode missing from the trip's own device's
  holdings report is put back in the trip; holdings carry etag, size and
  hash per episode; a device's event log can be sent for the operator.
- 2026-10-30 (orchestrator, under the owner's "a held copy is never lost
  mid-trip"; review of M20.4 E) — FR-A12, FR-A15, FR-T7: a trip no longer
  ends at its last confirmation; it is held until its deadline (finished when
  every episode was delivered, else expired) or cancelled, and starting the
  next trip on the show ends one with nothing left waiting. Revertible by one
  server constant (`FINISH_ON_LAST_CONFIRM`). A held copy is spared by
  retention, never keeps its source, and is re-offered only on a per-episode
  holdings report. The copy is ≈260 MB.
- 2026-10-31 (owner) — FR-A12, FR-A15, FR-T7: the trip-lifetime policy above
  is confirmed: a trip stays active until it is complete or its deadline hits,
  and the small copy stays on the server until a watch confirmation or the
  deadline. `FINISH_ON_LAST_CONFIRM` stays off; no longer a pending call.
- 2026-10-31 (owner) — FR-A12, FR-T7: "the trip should end when the last
  episode has been watched". An active trip ends **finished** once its user
  has watched every episode of it, whatever each episode's delivery state (one
  watched online while still waiting counts, and stops being waited for) and
  whatever its deadline; the completion that makes it so has the server look
  at once rather than at the next hourly check. Its copies then go as on any
  other end. Starting the next trip on the show ends a fully watched one
  too, even with an episode still waiting. The deadline and cancel ends are
  unchanged. Only completions recorded in Arc count, and the end is final (an
  un-mark after it does not reopen the trip).
- 2026-11-03 (owner) — **M21: any episode on click, walking a show, rewatch
  mode, demo removal, pack hygiene** (built in M21; FR-A1, FR-A4, FR-A8,
  FR-A9, FR-A10, FR-A11, FR-A14, FR-S4, FR-S5 item 3, FR-W1, FR-W4, FR-W5,
  FR-W6, new FR-W7, FR-M7, FR-T1, FR-D2, FR-D4, FR-D5, §1, §3, §5, §8; CLAUDE.md
  acquisition and MAL-write rules). Arc is used only by the owner. Owner:
  "we should make it so that every episode on every show is playable when
  clicked on, the episode goes into download and the video starts playing.
  also we will introduce a rewatch path, that will follow the same logic of
  normal shows, but not changing the mal entry." The decisions: (1) any
  episode on click — every episode of every show, list status irrelevant;
  one click is one demand plus the player (live for a single, "Downloading
  n %, plays when the file is complete" for a pack) — FR-A14; (2) a demand
  lives until finished in the current pass or untouched for D days, never
  shelved or cancelled for list status or progress — FR-A14, FR-T2; (3)
  walking: after a clicked episode plays, the normal N look-ahead applies
  from that position (halfway prefetch, thin-swarm N, device skip) without
  touching the list — FR-A1; (4) a cap `demand_max_open` (default 3, admin
  setting), demands outside K — FR-A14, FR-A10, FR-D2; (5) normal-mode list
  effects stay (finishing adds as Watching and advances MAL) — FR-S4; (6)
  rewatch is a per-show switch kept on the server, ending on off or on the
  pass's last episode, with no MAL write and no list change, a separate pass
  completion driving marks, Continue watching, Ready to watch and the hero
  pick, the same look-ahead from the pass's position, and MAL's rewatch
  fields untouched — FR-W7, FR-W5, FR-W1, FR-M7; (7) retention unchanged,
  a rewatch completion stamping a fresh anchor — FR-T1; (8) the docs
  rewritten (this entry); (9) the demo account and demo-only code removed —
  FR-D5 retired. Also moved from M17 into M21: match review for a season
  pack whose files cannot be identified — FR-A4, FR-A11, FR-D4 — and the
  `downloads/batch` leftover sweep — FR-T1. The text describes the target;
  "(M21)" marks what is not live until M21 ships.
- 2026-11-03 (owner, "go") — The five remaining M21 decisions, each on the
  orchestrator's recommendation: (1) "Try episode 1" (FR-A8) is folded into
  the click — the button goes now, the code later (FR-A8 retired); (2) a
  demand can be withdrawn — the ✕ on "Fetching on request", and the cap
  refusal lists the open demands (FR-A14); (3) Next season pressed during a
  rewatch carries the rewatch on to the sequel when its list entry has
  progress above 0 or is completed, otherwise it is normal mode with the
  entry created as Watching (FR-W7 item 5, FR-A9, FR-S5 item 3); (4) a pass
  on an airing show ends at the newest aired episode (FR-W7 item 4); (5) the
  "How Arc works" page is removed (FR-D5, §5).
- 2026-11-03 (orchestrator, small calls under the above) — `demand_max_open`
  0 means no cap (as `slot_cap_k`); a pack pick left waiting D days is
  dismissed on its own (FR-A4); the leftover sweep starts as a dry run and
  never touches a file changed within the last hour (FR-T1); `/api/auth/me`
  keeps `is_demo: false` for one release so a cached installed app does not
  reject it (FR-D5).
- 2026-11-03 (orchestrator's small call, reported to the owner) — the cap
  refusal (FR-A14) says "You already have 3 episodes on request." rather than
  "fetching on request", because the count includes ready-but-unwatched and
  unavailable episodes.
- 2026-11-03 (orchestrator's call, reported to the owner) — FR-T2 reworded
  (M21 T3 review): a walk's last move and a rewatch pass's start restart the
  stale clock of window wants only; a demand's clock is its own press or play.
- 2026-11-03 (orchestrator's call, reported to the owner) — A rewatch pass
  keeps its tail (FR-W7 item 4): the player keeps reporting through the
  credits after a pass ends, and those reports would otherwise newly complete
  the episode in normal mode and write to the list and MyAnimeList. The
  episode on which the pass ended keeps its tail for good while it stays
  at or past the mark; any other episode finished in the pass and still at
  or past the mark keeps it for one hour after the end (by finishing or by the
  switch). A resume days later, a scrub under the mark or an open from the
  start is normal mode. A pass ends at the server's moment, so a replayed
  finish never ends it before other records of the same pass.
- 2026-11-03 (orchestrator's call, reported to the owner) — FR-W1 / FR-W7
  item 2: during an open rewatch pass Continue watching lists only positions
  written since the pass began; a partial from before the pass belongs to
  Ready to watch, so no episode is on both shelves (M21 T4). The resume
  position itself is unchanged.
- 2026-11-04 (orchestrator's call, reported to the owner) — M21 T5: FR-T1 hold (b) clarified: a partial watch is one not
  finished since its last report, so a rewatch pass finish (left not
  completed by FR-W7) is a watched anchor with the 6-hour grace, not a
  partial that holds the file D days. A later report below the mark still
  counts as a partial.
- 2026-11-04 — M21 T7: FR-A4's pick clause gains the reconciliation sentence: a pick whose pack was removed from the torrent client is dismissed on its own (as one left D days is), and while a pick waits the daily look goes on with no second pick opened for the episode.
- 2026-11-04 (orchestrator's call) — M21 T7 fix round 1: FR-A4's pick clause also dismisses a pick nobody can make (no one wants the episode, or it is coming from another release), and a pick is refused while acquisition is paused or held, like any fetch.
- 2026-11-04 — M21 T9: the demo removal landed as FR-D5's retirement note says (wording moved to the past tense). Every former demo refusal now applies the normal rule to every account; `is_demo` is no longer a field anybody may set (a PATCH carrying it is a 422), and `/api/auth/me` still answers `is_demo: false` until the next release.
- 2026-11-04 (orchestrator's call, reported to the owner) — M21 T10: FR-W1's rewatch sentence and the Home row of the page table gain the "Rewatch" label on the Continue watching and Ready to watch tiles of a show in an open pass (the plan's optional item; built now). FR-A4 is unchanged: a pick whose pack left the client is still dismissed on its own, now only after two listings an hour apart both miss it (architecture §5.1).
- 2026-12-25 (owner) — **M22: redesign with motion, subtitles above the
  bar, password reset by email, full job control, download one episode
  without a trip** (§5 page table, navigation and Motion, FR-W1, FR-S5,
  FR-S9, FR-S10, new FR-S11, new §4.11 FR-E1–FR-E4, §2, §3, new FR-D6,
  FR-D1, FR-D2, FR-D3, new FR-A17, FR-A10, FR-T2, FR-U1, §7, §8, §9; CLAUDE.md
  acquisition rule (e)). The owner's words: a redesign of everything after
  a mock in the approved style ("looks good, i trust you to make it
  awesome") with animations ("it can't be boring"); "the subtitles need to
  always be above the playbar when its showing, so they should not be
  behind it"; "password reset with email, we might need to install an smtp
  server"; "full control on everything, start a waiting job, stop a job
  that is stuck, and so on"; "an option to download single episode without
  initiating a trip, just have a download button". Decided by the owner:
  every page redesigned — ground #0A0F0D, surface #111916, accent #2FD6C3,
  amber #F5C451, Sora headings and Inter body (self-hosted, same origin,
  no third-party request), a floating glass top bar with a pill segmented
  nav, a phone bottom pill tab bar, a banner hero for the next episode,
  rails, chips and pill buttons (§5); motion required (built with the Motion library, owner's later word the same day), honouring
  reduced motion (§5 Motion); subtitles above the bar in both the WebVTT
  and the burned-in case (FR-S11); reset with email, self-service and by
  an admin, invites by email (FR-E1–FR-E3); full job control (FR-D6);
  download one episode without a trip (FR-A17); a native iPad/iPhone app
  as M23, replacing the installed web app there (FR-U1, §8, §9). The text
  describes the target; "(M22)" marks what is not live until M22 ships.
- 2026-12-25 (orchestrator's call on the owner's delegation, revertible) —
  the plan's recommendations, adopted on "i trust you to make it awesome":
  (1) the Home hero is the next episode and the season recommendations
  become a "Picked for you" rail (FR-W1, §5); (2) the navigation labels
  Home · Schedule · My list, the downloads icon, the phone tabs Home ·
  Schedule · My list · Offline (Search where files cannot be kept) and the
  account sheet with Log out; "Watch Now" renamed Home (§5); (3) additive
  `arriving`, `demand` and `keep` fields on `GET /api/home` for the
  Arriving now panel (architecture §5b); (4) FR-W1 amended: the Airing this
  week chips show availability only (Ready, Arriving, Airs Fri 18:00,
  Watched); (5) an auto-advance countdown of 10 s from media `ended`,
  cancellable, never after a pass's or a season's last episode (FR-S5);
  (6) a "Skip 1:25" pill (+85 s, first five minutes); (7) a speed menu,
  client only; (8) the audio language as a non-interactive chip; (9)
  burned-in subtitles handled by fitting the picture above the bar, never
  cropping (FR-S11); (10) change password while signed in with a notice
  email (FR-E4); (11) link lifetimes 60 minutes self-service and 24 hours
  by default for an admin's, 1..72 (FR-E2, FR-E3); (12) email through
  Python's own `smtplib` in a thread, no new dependency, SMTP from env only
  (FR-E1); (13) the job-control schema with the log tail and a stored
  pause per type, and (14) `POST /api/jobs` narrowed to an allow-list
  (FR-D6); (15) the keep's own cap `keep_max_open`, default 5 — offered to
  the owner, who did not object — refused while paused or held, stale after
  D days untouched, ended by a device report, a finish or a withdraw, and
  shelved `kept_on_device` so the files follow the G-day grace (FR-A17,
  FR-D2); (16) a kept episode prepared for streaming as normal, never
  through the trip-only copy path (FR-A17); (17) token sign-in for native
  clients deferred to M23.
- 2026-12-25 (orchestrator, small calls under the above) — a stopped job
  ends in the existing `cancelled` status with "Stopped by an admin
  (<email>) at …", no new status; the worker looks for stop requests every
  2 seconds; Release is offered after a stop unanswered for 60 seconds or a
  stale worker heartbeat; Run now makes a job due now with a priority of at
  most 1 and never bypasses a pause; forgot-password limits 5 per network
  address and 3 per email address per hour; email bodies are plain text
  (FR-D6, FR-E1, FR-E2).
- 2026-12-25 — Mail provider for account email recorded as open in §9
  (relay on 587 recommended); webfont packaging recorded as open in §9.
- 2026-12-25 (owner, later) — **Motion uses a library; fonts are free.** "use as many fonts as you want. regarding motion-use library": the motion layer is built with the Motion library instead of CSS only (§5 "Motion"), and the webfonts come in as `@fontsource-variable` packages, more families allowed (§9).
- 2026-12-25 (M22 T1a fix) — §5 "Motion" no longer calls the nav pill's slide a shared-layout move: it is a measured slide, since the `domAnimation` feature set has no layout animations (architecture §3).
  Roadmap M15's design-pass and layout items and M17's email item moved
  into M22.
- 2026-12-25 (orchestrator, on the T4 Reviewer's confirmation) — FR-D6 item 3:
  `mal_import` is never interrupted (a rotated MyAnimeList refresh token
  would be lost and the user forced to link again), and so is `poll_qbit`
  (it changes qBittorrent before it commits); Stop on a never type is
  refused but recorded, which opens Release after 60 s with a "Cancel is the
  safe choice" warning; an admin's stop survives a restart or shutdown.
  Item 4: a release with Cancel gets the type's cleanup. Item 6: honest
  pause warnings for `poll_qbit` and `compute_wants` (both stay pausable).
  Item 7: the log tail is kept only for a run that did not end `done` or
  that warned, and is in the job detail only.
- 2026-12-25 (orchestrator, M22 T9) — **The Next countdown never demands an episode** (FR-S5, §5 Player): the countdown is not a user-originated press, per the acquisition non-negotiable (an episode is fetched on demand only when the user explicitly pressed play on it). It runs only when the next episode is ready on the server or on this device and at zero opens it; a next episode that is only fetchable gets the ordinary Next button with no countdown, and pressing it demands as before.
- 2026-12-25 (orchestrator, on the T5 Reviewer's findings) — FR-E2 amended:
  "Forgot password?" must not be a weapon against the account it names. A
  self-service request kills only earlier self-service links, never one an
  admin made; a request within 10 minutes of a link being emailed to that
  account sends nothing and kills nothing; nothing is queued while email is
  not configured; a link's lifetime counts from when its email is sent (a
  retried send gets the full lifetime). The answer stays the same for every
  address, and the 5-per-network / 3-per-address hourly limits stand. An
  admin making a link, a reset and a password change still kill every
  earlier link, and so does deactivating the account.
- 2026-12-25 (orchestrator, on the T6 Reviewer's finding) — FR-A17: a keep
  needs its own request, because the installed app re-sends the offline
  request by itself (its 20-second poll and its re-ask when a copy is
  missing, trip records included); that request on a not-ready episode is
  refused as before and keeps nothing. A repeated press on an open keep
  starts no new search and restamps it at most once an hour; a satisfied or
  stale keep counts toward no cap.
- 2026-12-25 (orchestrator, on the owner's delegation for the redesign, revertible) — M22 T7s: FR-W1's Arriving now panel made precise as built (decisions 3 and 5 of the M22 plan): Home may show that an episode is arriving, with its progress, for the viewer's **own** live wants only — searching, downloading or preparing, never ready, un-aired, failed or unavailable — ordered downloading, preparing, searching, at most 12, with the open demand and keep flags and counts by FR-A14's and FR-A17's own definitions; the Airing this week chips stay availability only. Read-only.
- 2026-12-26 (owner; M23 T0) — **The native iPad/iPhone app is specified** (new §4.12, FR-N1–FR-N7). From the owner's M23 answers: Swift + SwiftUI with AVPlayer; private TestFlight; parity with the installed web app (Home, Show, Player, Downloads, Schedule, My list, search, trips, keep, rewatch) with background downloads; extras **AirPlay to an Apple TV, new-episode notifications ("New + asked-for") and a Home Screen widget**; picture-in-picture and lock-screen controls offered and not chosen; minimum iOS 26.0 (both devices on 27); "Start phase A" with the plan's recommendations — device sessions of 180 days, revocable (FR-N1), generated API types, no third-party packages, Admin / MyAnimeList connect / Review / Recommendations / invites / password reset web-only (FR-N2). Taken as recommended by the orchestrator, reported for objection: subtitles over AirPlay drawn by the TV as the one exception to FR-S11 (FR-N3); background audio only while AirPlaying, local playback pausing in the background, no Now Playing or remote commands (FR-N3, FR-N7); `httpx[http2]` and APNs keys by env only (§9); bundle id `dev.atomworks.arc` and store name "Arc Anime"; uploads from the build Mac on the owner's word, never from CI; an `ios` CI job on macOS runners, path-filtered; the iOS install line retired at the M23 DoD (FR-U1); the widget fetching Home itself (FR-N6). §8: AirPlay is in (from the app); Chromecast, PiP, lock-screen controls and background playback without AirPlay are out; episode email stays out, push for a ready episode is FR-N5 — the "notifications (email/push) stay out" lines in FR-W1, FR-W6 and FR-E1 now say so (failures are never notified), and the earlier log entries saying so stand as history (the FR-W6 one carries a dated note). §7 gains device tokens (hash only, Keychain, bearer, revocation, CSRF by `Origin` unchanged). §9: Native app row updated, an APNs row added, and **the AirPlay media grant recorded as open** — asked only if spike S3 shows the Apple TV does not carry the session; the "media routes require a session" rule is unchanged.
- 2026-12-26 — §9 Mail provider closed: a relay on port 587 (owner, 2026-12-25; live since the M22 deploy, test email delivered).
- 2026-12-26 (M23 T1 and T3 built; docs reconciled) — FR-N1 device sessions are built as written, with the review's additions: sign-in refuses control characters and never echoes input (§7 device tokens), deactivating an account ends all its sessions (FR-D1, FR-N1), and an admin's listing of a user's devices comes with the web devices page (T14), only the revoke being in the API so far. The Xcode skeleton and the `ios` CI job (T3) are built; the generator's two build-time third-party dependencies (OpenAPIKit, Yams) are not linked into the app, so the "no third-party packages" decision stands. No requirement changed.
