"""The migration history and the models must agree, and be reversible.

These are synchronous tests: Alembic's ``env.py`` drives an async engine with
``asyncio.run``, which cannot be nested inside pytest-asyncio's loop. The
``pg_engine`` fixture is requested for its side effect — it is what creates
and migrates the test database.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy import Connection, text
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine
from sqlalchemy.pool import NullPool

from alembic import command
from arc.models import (
    DEVICE_REPORTS_INDEX,
    EPISODE_FILE_INDEX,
    HOLDINGS_USER_REPORTED_INDEX,
    IN_PROGRESS_INDEX,
    OFFLINE_SEARCH_INDEX,
    ONE_ACTIVE_TRIP_INDEX,
    OPEN_REWATCH_INDEX,
    PACK_PICK_EPISODE_INDEX,
    PENDING_PACK_PICK_INDEX,
    PREPARE_EPISODE_INDEX,
    REWATCH_LOOKUP_INDEX,
    TRIP_EPISODE_INDEX,
    WANTED_CLAIM_INDEX,
    Base,
)
from arc.models.settings import DEFAULT_SETTINGS
from tests.conftest import alembic_config

pytestmark = pytest.mark.pg


def _diff(url: str) -> list[Any]:
    """Autogenerate's view of "models minus database"."""

    def compare(connection: Connection) -> list[Any]:
        context = MigrationContext.configure(
            connection,
            opts={"compare_type": True, "target_metadata": Base.metadata},
        )
        return compare_metadata(context, Base.metadata)

    async def run() -> list[Any]:
        engine = create_async_engine(url, poolclass=NullPool)
        try:
            async with engine.connect() as connection:
                return await connection.run_sync(compare)
        finally:
            await engine.dispose()

    return asyncio.run(run())


def _index_definition(url: str, table: str, name: str) -> str | None:
    """``pg_indexes.indexdef`` for one index, or ``None`` if it is not there."""

    async def run() -> str | None:
        engine = create_async_engine(url, poolclass=NullPool)
        try:
            async with engine.connect() as connection:
                found = await connection.execute(
                    text(
                        "SELECT indexdef FROM pg_indexes "
                        "WHERE tablename = :table AND indexname = :name"
                    ),
                    {"table": table, "name": name},
                )
                row = found.first()
                return None if row is None else str(row[0])
        finally:
            await engine.dispose()

    return asyncio.run(run())


def _check_constraint(url: str, table: str, name: str) -> str | None:
    """One CHECK constraint's definition, or ``None`` if it is not there.

    Its own helper because autogenerate does **not** compare check
    constraints: ``test_models_and_migrations_agree`` would stay green with
    ``ck_torrents_kind_episode`` missing from the database entirely.
    """

    async def run() -> str | None:
        engine = create_async_engine(url, poolclass=NullPool)
        try:
            async with engine.connect() as connection:
                found = await connection.execute(
                    text(
                        "SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c "
                        "JOIN pg_class t ON t.oid = c.conrelid "
                        "WHERE t.relname = :table AND c.conname = :name"
                    ),
                    {"table": table, "name": name},
                )
                row = found.first()
                return None if row is None else str(row[0])
        finally:
            await engine.dispose()

    return asyncio.run(run())


def _fetch_settings(url: str) -> dict[str, Any]:
    async def run() -> dict[str, Any]:
        engine = create_async_engine(url, poolclass=NullPool)
        try:
            async with engine.connect() as connection:
                rows = await connection.execute(text("SELECT key, value FROM settings"))
                return dict(rows.all())  # type: ignore[arg-type]
        finally:
            await engine.dispose()

    return asyncio.run(run())


def _execute(url: str, sql: str, params: dict[str, Any] | None = None) -> None:
    async def run() -> None:
        engine = create_async_engine(url, poolclass=NullPool)
        try:
            async with engine.begin() as connection:
                await connection.execute(text(sql), params or {})
        finally:
            await engine.dispose()

    asyncio.run(run())


#: The revision before ``seed_m20_settings``, and that revision itself.
BEFORE_M20_SEED = "f1a6d3c08b52"
M20_SEED = "a7d2e5c9f318"
M20_KEYS = ("watched_grace_hours", "min_seeders_warn")
BEFORE_SWARM_SEED = "244fbc2111f9"
SWARM_SEED = "c4b8e1f2a9d6"
SWARM_KEYS = ("batch_prefer_ratio", "slow_swarm_seeders", "look_ahead_slow")


def _set_look_ahead(url: str, value: int) -> None:
    _execute(
        url,
        "UPDATE settings SET value = CAST(:value AS jsonb) WHERE key = 'look_ahead_n'",
        {"value": str(value)},
    )


@pytest.mark.parametrize(("before", "after"), [(2, 1), (3, 3), (1, 1), (0, 0)])
def test_the_m20_seed_moves_look_ahead_only_from_2(
    pg_engine: AsyncEngine, test_database_url: str, before: int, after: int
) -> None:
    """Owner Q9 (2026-10-13): N moves 2 → 1 only where it is still the seed."""
    config = alembic_config(test_database_url)
    try:
        command.downgrade(config, BEFORE_M20_SEED)
        assert not set(M20_KEYS) & set(_fetch_settings(test_database_url))
        _set_look_ahead(test_database_url, before)

        command.upgrade(config, M20_SEED)

        seeded = _fetch_settings(test_database_url)
        assert seeded["look_ahead_n"] == after
        assert seeded["watched_grace_hours"] == 6
        assert seeded["min_seeders_warn"] == 3
    finally:
        command.upgrade(config, "head")
        _set_look_ahead(test_database_url, int(DEFAULT_SETTINGS["look_ahead_n"]))


def test_the_m20_seed_keeps_values_set_by_hand(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """``ON CONFLICT DO NOTHING``: a row already there keeps its value."""
    config = alembic_config(test_database_url)
    try:
        command.downgrade(config, BEFORE_M20_SEED)
        _execute(
            test_database_url,
            "INSERT INTO settings (key, value) VALUES "
            "('watched_grace_hours', '24'::jsonb), ('min_seeders_warn', '0'::jsonb)",
        )

        command.upgrade(config, M20_SEED)

        seeded = _fetch_settings(test_database_url)
        assert seeded["watched_grace_hours"] == 24
        assert seeded["min_seeders_warn"] == 0
    finally:
        command.upgrade(config, "head")
        for key in M20_KEYS:
            _execute(
                test_database_url,
                "UPDATE settings SET value = CAST(:value AS jsonb) WHERE key = :key",
                {"key": key, "value": str(DEFAULT_SETTINGS[key])},
            )


def test_the_swarm_seed_inserts_defaults_and_keeps_values_set_by_hand(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """The 2026-10-20 seed: defaults where absent, a hand-set row kept."""
    config = alembic_config(test_database_url)
    try:
        command.downgrade(config, BEFORE_SWARM_SEED)
        assert not set(SWARM_KEYS) & set(_fetch_settings(test_database_url))
        _execute(
            test_database_url,
            "INSERT INTO settings (key, value) VALUES ('batch_prefer_ratio', '0'::jsonb)",
        )

        command.upgrade(config, SWARM_SEED)

        seeded = _fetch_settings(test_database_url)
        assert seeded["batch_prefer_ratio"] == 0
        assert seeded["slow_swarm_seeders"] == 20
        assert seeded["look_ahead_slow"] == 3

        command.downgrade(config, BEFORE_SWARM_SEED)
        assert not set(SWARM_KEYS) & set(_fetch_settings(test_database_url))
    finally:
        command.upgrade(config, "head")
        for key in SWARM_KEYS:
            _execute(
                test_database_url,
                "UPDATE settings SET value = CAST(:value AS jsonb) WHERE key = :key",
                {"key": key, "value": str(DEFAULT_SETTINGS[key])},
            )


@pytest.mark.parametrize(("before", "after"), [(1, 2), (3, 3), (2, 2)])
def test_the_m20_seed_downgrade_restores_2_only_where_1(
    pg_engine: AsyncEngine, test_database_url: str, before: int, after: int
) -> None:
    config = alembic_config(test_database_url)
    try:
        _set_look_ahead(test_database_url, before)

        command.downgrade(config, BEFORE_M20_SEED)

        seeded = _fetch_settings(test_database_url)
        assert seeded["look_ahead_n"] == after
        assert not set(M20_KEYS) & set(seeded)
    finally:
        command.upgrade(config, "head")
        _set_look_ahead(test_database_url, int(DEFAULT_SETTINGS["look_ahead_n"]))


def test_migrations_round_trip(pg_engine: AsyncEngine, test_database_url: str) -> None:
    """head → base → head. A downgrade that does not work is not a downgrade."""
    config = alembic_config(test_database_url)

    command.downgrade(config, "base")
    command.upgrade(config, "head")

    assert _diff(test_database_url) == []


def test_models_and_migrations_agree(pg_engine: AsyncEngine, test_database_url: str) -> None:
    """Autogenerate must find nothing: the migration *is* the models.

    This catches a column added to a model without a migration — the failure
    mode that otherwise only shows up on someone else's machine.
    """
    diff = _diff(test_database_url)

    assert diff == [], f"models and migrations disagree: {diff}"


def test_settings_are_seeded(pg_engine: AsyncEngine, test_database_url: str) -> None:
    """The initial migration seeds every rule with its documented default."""
    seeded = _fetch_settings(test_database_url)

    assert seeded == dict(DEFAULT_SETTINGS)
    assert len(seeded) == 24
    # max_transcodes is env-only (arc.config), never a row here.
    assert "max_transcodes" not in seeded
    # The values the spec names explicitly (FR-A1, FR-A3, FR-T1, FR-T2).
    # N is 1 since M20 (owner 2026-10-13): the initial migration seeds 2 and
    # ``seed_m20_settings`` moves a row still at 2 to 1.
    assert seeded["look_ahead_n"] == 1
    assert seeded["grace_days_g"] == 7
    assert seeded["unwatched_days_d"] == 21
    assert seeded["preferred_resolution"] == "1080p"
    assert seeded["sub_lang"] == "en"
    assert seeded["audio_lang"] == "ja"
    # The kill switch is seeded off: a fresh install acquires (spec §4.2).
    assert seeded["acquisition_paused"] is False
    # And the storage floor is seeded on: a fresh install holds itself below
    # 10 GB free rather than filling the volume (FR-T6).
    assert seeded["min_free_gb"] == 10
    # And the per-user slot cap (FR-A10): five shows fetching at once.
    assert seeded["slot_cap_k"] == 5
    # The batch fallback is seeded **on** (FR-A11): a finished show with no
    # single may take a pack and fetch one file out of it. It is the switch for
    # the riskiest acquisition change since M6, so it has to be findable.
    assert seeded["batch_fallback"] is True
    # And the idle rule for the small offline copies (FR-P6, M19): a ready
    # episode's copy nobody fetches for a week is deleted.
    assert seeded["offline_idle_days"] == 7
    # And the two trip rules (FR-A12, M19 T3): at most fifty episodes a trip,
    # and a fortnight for a copy to be claimed.
    assert seeded["trip_max_episodes"] == 50
    assert seeded["trip_copy_days"] == 14
    # And the trip pack's seeder floor (owner incident 2026-10-06): a pack Nyaa
    # lists with fewer than ten seeders is not preferred to singles.
    assert seeded["trip_pack_min_seeders"] == 10
    # And M20's two rules (FR-D2): six hours' grace after watching, and a
    # warning below three seeders.
    assert seeded["watched_grace_hours"] == 6
    assert seeded["min_seeders_warn"] == 3
    # And the three swarm rules (FR-A1, FR-A11, owner 2026-10-20).
    assert seeded["batch_prefer_ratio"] == 3
    assert seeded["slow_swarm_seeders"] == 20
    assert seeded["look_ahead_slow"] == 3
    # And M21's two (FR-A14, FR-T1): three open demands per user, and the
    # leftover sweep starting dry.
    assert seeded["demand_max_open"] == 3
    assert seeded["batch_sweep_dry_run"] is True
    # And M22's open-keep cap (FR-A17): five episodes kept for a device.
    assert seeded["keep_max_open"] == 5


def test_the_history_is_one_squashed_root_and_a_straight_chain(test_database_url: str) -> None:
    """M3b squashed M1–M3's four revisions into one fresh initial schema.

    Nothing had shipped, and a chain whose first revision creates ``anime`` with
    the AniList id as its primary key and whose last one re-keys the table is
    harder to read than the schema it produces. What is asserted now is what
    survives that: exactly one root, one head, and no branches — so a second
    revision is a deliberate link on the end rather than a fork nobody noticed.
    """
    script = ScriptDirectory.from_config(alembic_config(test_database_url))
    revisions = list(script.walk_revisions())

    roots = [rev.revision for rev in revisions if rev.down_revision is None]
    assert roots == ["4d1c3479c036"]
    assert len(script.get_heads()) == 1
    # walk_revisions goes head to root, one step at a time: a straight chain.
    assert len(revisions) == len({rev.revision for rev in revisions})
    assert script.get_current_head() == revisions[0].revision


def test_the_prepare_episode_index_is_created_by_a_migration(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """The one index autogenerate cannot write for itself.

    ``latest_transcode_jobs`` matches on ``payload->>'episode_id'``, which is an
    expression, and the index is partial on the two prepare job types
    (``transcode`` and, since M20, ``remux``). Neither is something a
    column-level model declaration can express, so both are written out in the
    migration — and an index that exists only in a migration is an index a
    future squash can silently drop. This is the assertion that notices.
    """
    definition = _index_definition(test_database_url, "jobs", PREPARE_EPISODE_INDEX)

    assert definition is not None, f"{PREPARE_EPISODE_INDEX} is not on the jobs table"
    assert "payload ->> 'episode_id'" in definition
    assert "WHERE" in definition and "'transcode'" in definition and "'remux'" in definition
    assert _index_definition(test_database_url, "jobs", "ix_jobs_transcode_episode") is None


#: The revision that added ``renditions.kind`` and the prepare index (M20 T2).
M20_REMUX = "caf1811e8ee6"


def _columns(url: str, table: str) -> dict[str, tuple[str, str | None, str]]:
    """``column → (data type, default, nullable)`` for one table."""

    async def run() -> dict[str, tuple[str, str | None, str]]:
        engine = create_async_engine(url, poolclass=NullPool)
        try:
            async with engine.connect() as connection:
                rows = await connection.execute(
                    text(
                        "SELECT column_name, data_type, column_default, is_nullable "
                        "FROM information_schema.columns WHERE table_name = :table"
                    ),
                    {"table": table},
                )
                return {str(r[0]): (str(r[1]), r[2], str(r[3])) for r in rows.all()}
        finally:
            await engine.dispose()

    return asyncio.run(run())


def test_the_remux_revision_upgrades_and_downgrades(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """``renditions.kind``/``text_subtitles`` and the widened index, both ways.

    Down: the columns are gone and the transcode-only index is back. Up again:
    an existing row reads as a transcode with no text track, which is what
    every rendition made before M20 is.
    """
    config = alembic_config(test_database_url)
    try:
        command.downgrade(config, M20_SEED)
        columns = _columns(test_database_url, "renditions")
        assert "kind" not in columns and "text_subtitles" not in columns
        old = _index_definition(test_database_url, "jobs", "ix_jobs_transcode_episode")
        assert old is not None and "'remux'" not in old
        assert _index_definition(test_database_url, "jobs", PREPARE_EPISODE_INDEX) is None

        command.upgrade(config, M20_REMUX)
        columns = _columns(test_database_url, "renditions")
        assert columns["kind"][0] == "character varying"
        assert "transcode" in str(columns["kind"][1]) and columns["kind"][2] == "NO"
        assert columns["text_subtitles"][0] == "boolean"
        assert "false" in str(columns["text_subtitles"][1])
        assert columns["text_subtitles"][2] == "NO"
        assert _index_definition(test_database_url, "jobs", PREPARE_EPISODE_INDEX) is not None
    finally:
        command.upgrade(config, "head")


def test_the_in_progress_index_is_created_by_a_migration(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """The second index autogenerate cannot write for itself.

    ``continue_watching`` reads one user's *unfinished* rows newest first, so
    the index is ordered ``DESC`` and partial on ``completed = false`` —
    neither of which a column-level model declaration can express, so both are
    written out in the migration. An index that lives only in a migration is
    one a future squash can silently drop; this is what notices.
    """
    definition = _index_definition(test_database_url, "watch_progress", IN_PROGRESS_INDEX)

    assert definition is not None, f"{IN_PROGRESS_INDEX} is not on the watch_progress table"
    assert "user_id" in definition and "updated_at DESC" in definition
    assert "WHERE" in definition and "completed = false" in definition


def test_the_offline_search_index_is_a_trigram_index(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """The third index that needs more than a column declaration.

    M15.5's search runs ``search_text ILIKE '%needle%'`` over 41k rows, which a
    btree cannot answer at all. It needs a GIN index with ``gin_trgm_ops``, and
    that operator class needs the ``pg_trgm`` extension — installed by the same
    migration. If the extension were ever missing, the index would silently
    become something else and the search would silently become a sequential
    scan, which is exactly the kind of regression nothing else would notice.
    """
    definition = _index_definition(test_database_url, "offline_anime", OFFLINE_SEARCH_INDEX)

    assert definition is not None, f"{OFFLINE_SEARCH_INDEX} is not on the offline_anime table"
    assert "USING gin" in definition
    assert "gin_trgm_ops" in definition


def test_the_wanted_claim_index_is_partial_and_unique(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """The invariant behind "one batch, several wants" (FR-A11, 2026-09-18).

    An episode has at most **one** live claim anywhere, and it is a partial
    unique index rather than a rule in code because three modules write
    ``wanted``: the pick, the reconciler's cancel and the retention sweep. If
    the predicate were lost the index would become "one row per episode ever",
    which would refuse the un-wanted history the attach path reads — and if the
    uniqueness were lost two torrents could fetch the same episode.
    """
    definition = _index_definition(test_database_url, "torrent_files", WANTED_CLAIM_INDEX)

    assert definition is not None, f"{WANTED_CLAIM_INDEX} is not on the torrent_files table"
    assert "UNIQUE INDEX" in definition
    assert "(episode_id)" in definition
    assert "WHERE (wanted AND (episode_id IS NOT NULL))" in definition


def test_the_torrent_file_episode_index_is_partial(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """ "Which file holds this episode?", over the rows that name one.

    Partial because most of a pack's files — fonts, NCOPs, extras — name no
    episode at all, and an index over those rows would be an index of nulls.
    """
    definition = _index_definition(test_database_url, "torrent_files", EPISODE_FILE_INDEX)

    assert definition is not None, f"{EPISODE_FILE_INDEX} is not on the torrent_files table"
    assert "UNIQUE" not in definition
    assert "WHERE (episode_id IS NOT NULL)" in definition


def test_the_torrent_file_index_is_unique_per_torrent(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """``filePrio`` takes an index, so two rows for one index is a wrong write."""
    definition = _index_definition(
        test_database_url, "torrent_files", "ux_torrent_files_torrent_index"
    )

    assert definition is not None
    assert "UNIQUE INDEX" in definition
    assert "(torrent_id, file_index)" in definition


def test_the_kind_episode_check_is_created_by_a_migration(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """``ck_torrents_kind_episode``: a single names its episode, a batch none.

    Autogenerate does not compare check constraints at all, so nothing else in
    this file would notice it missing — and it is the constraint that keeps a
    batch out of every ``episode_id``-keyed query, each of which would
    otherwise delete a torrent several episodes share with its files.
    """
    definition = _check_constraint(test_database_url, "torrents", "ck_torrents_kind_episode")

    assert definition is not None, "ck_torrents_kind_episode is not on the torrents table"
    assert "'single'" in definition and "episode_id IS NOT NULL" in definition
    assert "'batch'" in definition and "episode_id IS NULL" in definition


def test_the_unmarked_at_column_is_created_by_a_migration(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """``watch_progress.unmarked_at`` (FR-S8, owner 2026-10-05): nullable timestamptz.

    Nullable because every row that existed before it has no recorded un-mark,
    and a backfilled time would be a claim about when somebody pressed a button
    that nobody can make.
    """

    async def run() -> tuple[str, str] | None:
        engine = create_async_engine(test_database_url, poolclass=NullPool)
        try:
            async with engine.connect() as connection:
                found = await connection.execute(
                    text(
                        "SELECT data_type, is_nullable FROM information_schema.columns "
                        "WHERE table_name = 'watch_progress' AND column_name = 'unmarked_at'"
                    )
                )
                row = found.first()
                return None if row is None else (str(row[0]), str(row[1]))
        finally:
            await engine.dispose()

    assert asyncio.run(run()) == ("timestamp with time zone", "YES")


def test_the_offline_copies_table_is_keyed_on_the_episode(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """``offline_copies`` (FR-P6, M19 T1): one row per episode, and no path column.

    The primary key *is* the episode, so two requests cannot make two rows; and
    the file is derived from the id (``offline/<id>.mp4``), so there is no
    column a hand edit could point somewhere else.
    """

    async def run() -> tuple[list[str], str | None]:
        engine = create_async_engine(test_database_url, poolclass=NullPool)
        try:
            async with engine.connect() as connection:
                columns = await connection.execute(
                    text(
                        "SELECT column_name FROM information_schema.columns "
                        "WHERE table_name = 'offline_copies' ORDER BY column_name"
                    )
                )
                key = await connection.execute(
                    text(
                        "SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c "
                        "JOIN pg_class t ON t.oid = c.conrelid "
                        "WHERE t.relname = 'offline_copies' AND c.contype = 'p'"
                    )
                )
                row = key.first()
                return [str(name) for (name,) in columns.all()], (
                    None if row is None else str(row[0])
                )
        finally:
            await engine.dispose()

    columns, primary = asyncio.run(run())
    assert "episode_id" in columns and "state" in columns and "last_served_at" in columns
    assert not any("path" in name for name in columns)
    assert primary == "PRIMARY KEY (episode_id)"


def test_one_active_trip_per_show_is_a_partial_unique_index(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """``ux_trips_one_active_per_show`` (FR-A12, owner 2026-10-28).

    Partial on ``state = 'active'`` so a user's finished and cancelled trips
    do not count; unique on ``(user_id, anime_id)`` so a second request racing
    the create path's own check cannot make two on one show, while any number
    of shows may each have one.
    """
    definition = _index_definition(test_database_url, "trips", ONE_ACTIVE_TRIP_INDEX)

    assert ONE_ACTIVE_TRIP_INDEX == "ux_trips_one_active_per_show"
    assert definition is not None, f"{ONE_ACTIVE_TRIP_INDEX} is not on the trips table"
    assert "UNIQUE INDEX" in definition
    assert "(user_id, anime_id)" in definition
    assert "WHERE" in definition and "'active'" in definition
    assert _index_definition(test_database_url, "trips", OLD_TRIP_INDEX) is None


#: ``trips_one_active_per_show`` (2026-10-28) and the revision it sits on.
PER_SHOW_TRIPS = "5d3e9a7c1b20"
BEFORE_PER_SHOW_TRIPS = "c4b8e1f2a9d6"
OLD_TRIP_INDEX = "ux_trips_one_active_per_user"
_TRIPS_USER = "migration-trips@arc.test"


def _two_active_trips(url: str) -> None:
    """One user with active trips on two shows: what the per-user index forbade."""
    _execute(
        url,
        "WITH u AS (INSERT INTO users (email, password_hash) VALUES (:email, 'x') "
        "RETURNING id), "
        "a AS (INSERT INTO anime (anilist_id, title_romaji) "
        "VALUES (989901, 'Migration A'), (989902, 'Migration B') "
        "RETURNING id) "
        "INSERT INTO trips (user_id, anime_id, first_number, last_number, count, state, "
        "created_at, deadline_at) "
        "SELECT u.id, a.id, 1, 2, 2, 'active', now(), now() FROM u, a",
        {"email": _TRIPS_USER},
    )


def _drop_trips_user(url: str) -> None:
    _execute(
        url,
        "DELETE FROM anime WHERE id IN (SELECT anime_id FROM trips t JOIN users u "
        "ON u.id = t.user_id WHERE u.email = :email)",
        {"email": _TRIPS_USER},
    )
    _execute(url, "DELETE FROM users WHERE email = :email", {"email": _TRIPS_USER})


def test_the_per_show_trip_index_goes_up_and_down(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """The per-user index comes back on the way down and goes on the way up."""
    config = alembic_config(test_database_url)
    try:
        command.downgrade(config, BEFORE_PER_SHOW_TRIPS)
        old = _index_definition(test_database_url, "trips", OLD_TRIP_INDEX)
        assert old is not None and "(user_id)" in old and "'active'" in old
        assert _index_definition(test_database_url, "trips", ONE_ACTIVE_TRIP_INDEX) is None

        command.upgrade(config, PER_SHOW_TRIPS)

        assert _index_definition(test_database_url, "trips", OLD_TRIP_INDEX) is None
        new = _index_definition(test_database_url, "trips", ONE_ACTIVE_TRIP_INDEX)
        assert new is not None and "(user_id, anime_id)" in new
    finally:
        command.upgrade(config, "head")


def test_the_per_show_downgrade_refuses_a_user_with_several_active_trips(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """It names the users and changes nothing, rather than picking trips to end."""
    config = alembic_config(test_database_url)
    _two_active_trips(test_database_url)
    try:
        with pytest.raises(RuntimeError, match="more than one active trip"):
            command.downgrade(config, BEFORE_PER_SHOW_TRIPS)
        assert _index_definition(test_database_url, "trips", ONE_ACTIVE_TRIP_INDEX) is not None
        assert _index_definition(test_database_url, "trips", OLD_TRIP_INDEX) is None
    finally:
        _drop_trips_user(test_database_url)
        command.upgrade(config, "head")


def test_trip_episodes_are_indexed_by_episode(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    definition = _index_definition(test_database_url, "trip_episodes", TRIP_EPISODE_INDEX)

    assert definition is not None
    assert "UNIQUE" not in definition and "(episode_id)" in definition


def test_wants_trip_is_not_null_and_defaults_false(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """``wants.trip``: every row that existed before trips reads false."""

    async def run() -> tuple[str, str, str | None] | None:
        engine = create_async_engine(test_database_url, poolclass=NullPool)
        try:
            async with engine.connect() as connection:
                found = await connection.execute(
                    text(
                        "SELECT data_type, is_nullable, column_default "
                        "FROM information_schema.columns "
                        "WHERE table_name = 'wants' AND column_name = 'trip'"
                    )
                )
                row = found.first()
                return None if row is None else (str(row[0]), str(row[1]), row[2])
        finally:
            await engine.dispose()

    assert asyncio.run(run()) == ("boolean", "NO", "false")


def test_show_pins_is_a_cascading_pair(pg_engine: AsyncEngine, test_database_url: str) -> None:
    """``show_pins`` (FR-T8, M20 T8): the pair is the key and both keys cascade.

    A second pin is the same row, and a deleted account or show takes its pins
    with it. The round trip above covers the downgrade.
    """
    pk = _check_constraint(test_database_url, "show_pins", "pk_show_pins")
    user_fk = _check_constraint(test_database_url, "show_pins", "fk_show_pins_user_id_users")
    anime_fk = _check_constraint(test_database_url, "show_pins", "fk_show_pins_anime_id_anime")

    assert pk == "PRIMARY KEY (user_id, anime_id)"
    assert user_fk is not None and "ON DELETE CASCADE" in user_fk
    assert anime_fk is not None and "ON DELETE CASCADE" in anime_fk


def _column_types(url: str, table: str) -> dict[str, tuple[str, str]]:
    """``column → (data_type, is_nullable)`` for one table, from the catalogue."""

    async def run() -> dict[str, tuple[str, str]]:
        engine = create_async_engine(url, poolclass=NullPool)
        try:
            async with engine.connect() as connection:
                found = await connection.execute(
                    text(
                        "SELECT column_name, data_type, is_nullable "
                        "FROM information_schema.columns WHERE table_name = :table"
                    ),
                    {"table": table},
                )
                return {str(row[0]): (str(row[1]), str(row[2])) for row in found.all()}
        finally:
            await engine.dispose()

    return asyncio.run(run())


def test_wants_demanded_at_is_a_nullable_timestamp(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """``wants.demanded_at`` (FR-A14, M20): null for every want made before it."""
    columns = _column_types(test_database_url, "wants")

    assert columns["demanded_at"] == ("timestamp with time zone", "YES")


def test_device_holdings_is_keyed_per_device_and_indexed_per_user_report(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """``device_holdings`` (FR-A15, M20): the shape the reconciler and the PUT rely on."""
    columns = _column_types(test_database_url, "device_holdings")

    assert columns == {
        "user_id": ("bigint", "NO"),
        "device_id": ("character varying", "NO"),
        "episode_id": ("bigint", "NO"),
        "reported_at": ("timestamp with time zone", "NO"),
        "etag": ("character varying", "YES"),
        "size": ("bigint", "YES"),
        "sha256": ("character varying", "YES"),
    }
    primary = _index_definition(test_database_url, "device_holdings", "pk_device_holdings")
    assert primary is not None and "(user_id, device_id, episode_id)" in primary
    lookup = _index_definition(test_database_url, "device_holdings", HOLDINGS_USER_REPORTED_INDEX)
    assert lookup is not None and "(user_id, reported_at)" in lookup


#: ``torrents_evicted_at`` (M20 T9) and the revision it sits on.
EVICTED_AT = "244fbc2111f9"
BEFORE_EVICTED_AT = "caf1811e8ee6"


def _torrents_column(url: str, column: str) -> tuple[str, str] | None:
    async def run() -> tuple[str, str] | None:
        engine = create_async_engine(url, poolclass=NullPool)
        try:
            async with engine.connect() as connection:
                found = await connection.execute(
                    text(
                        "SELECT data_type, is_nullable FROM information_schema.columns "
                        "WHERE table_name = 'torrents' AND column_name = :column"
                    ),
                    {"column": column},
                )
                row = found.first()
                return None if row is None else (str(row[0]), str(row[1]))
        finally:
            await engine.dispose()

    return asyncio.run(run())


def test_torrents_evicted_at_goes_up_and_down(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """``torrents.evicted_at`` (M20 T9): a nullable timestamptz, and reversible."""
    config = alembic_config(test_database_url)
    column = ("timestamp with time zone", "YES")
    assert _torrents_column(test_database_url, "evicted_at") == column
    try:
        command.downgrade(config, BEFORE_EVICTED_AT)
        assert _torrents_column(test_database_url, "evicted_at") is None
        command.upgrade(config, EVICTED_AT)
        assert _torrents_column(test_database_url, "evicted_at") == column
    finally:
        command.upgrade(config, "head")


REDONE_AT = "8b6f2d4e1a73"
BEFORE_REDONE_AT = "5d3e9a7c1b20"


def _column(url: str, table: str, column: str) -> tuple[str, str] | None:
    async def run() -> tuple[str, str] | None:
        engine = create_async_engine(url, poolclass=NullPool)
        try:
            async with engine.connect() as connection:
                found = await connection.execute(
                    text(
                        "SELECT data_type, is_nullable FROM information_schema.columns "
                        "WHERE table_name = :table AND column_name = :column"
                    ),
                    {"table": table, "column": column},
                )
                row = found.first()
                return None if row is None else (str(row[0]), str(row[1]))
        finally:
            await engine.dispose()

    return asyncio.run(run())


def test_offline_copies_redone_at_goes_up_and_down(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """``offline_copies.redone_at`` (M20.4): a nullable timestamptz, and reversible."""
    config = alembic_config(test_database_url)
    column = ("timestamp with time zone", "YES")
    assert _column(test_database_url, "offline_copies", "redone_at") == column
    try:
        command.downgrade(config, BEFORE_REDONE_AT)
        assert _column(test_database_url, "offline_copies", "redone_at") is None
        command.upgrade(config, REDONE_AT)
        assert _column(test_database_url, "offline_copies", "redone_at") == column
    finally:
        command.upgrade(config, "head")


TRIPS_DEVICE_ID = "3f7a1c9e5b42"
BEFORE_TRIPS_DEVICE_ID = REDONE_AT


def test_trips_device_id_goes_up_and_down(pg_engine: AsyncEngine, test_database_url: str) -> None:
    """``trips.device_id`` (owner, 2026-10-30): a nullable varchar(36), and reversible."""
    config = alembic_config(test_database_url)
    column = ("character varying", "YES")
    assert _column(test_database_url, "trips", "device_id") == column
    try:
        command.downgrade(config, BEFORE_TRIPS_DEVICE_ID)
        assert _column(test_database_url, "trips", "device_id") is None
        command.upgrade(config, TRIPS_DEVICE_ID)
        assert _column(test_database_url, "trips", "device_id") == column
    finally:
        command.upgrade(config, "head")


VERIFIED_DELIVERY = "a7c2e4f9d1b3"
BEFORE_VERIFIED_DELIVERY = TRIPS_DEVICE_ID


def test_verified_delivery_goes_up_and_down(pg_engine: AsyncEngine, test_database_url: str) -> None:
    """``offline_copies.sha256``, the holdings detail and ``device_reports`` (2026-10-30)."""
    config = alembic_config(test_database_url)
    text_column = ("character varying", "YES")
    assert _column(test_database_url, "offline_copies", "sha256") == text_column
    assert _column(test_database_url, "device_holdings", "size") == ("bigint", "YES")
    assert _column_types(test_database_url, "device_reports") == {
        "id": ("bigint", "NO"),
        "user_id": ("bigint", "NO"),
        "device_id": ("character varying", "NO"),
        "received_at": ("timestamp with time zone", "NO"),
        "events": ("jsonb", "NO"),
    }
    lookup = _index_definition(test_database_url, "device_reports", DEVICE_REPORTS_INDEX)
    assert lookup is not None and "(device_id, received_at)" in lookup
    try:
        command.downgrade(config, BEFORE_VERIFIED_DELIVERY)
        assert _column(test_database_url, "offline_copies", "sha256") is None
        assert _column(test_database_url, "device_holdings", "etag") is None
        assert _column_types(test_database_url, "device_reports") == {}
        command.upgrade(config, VERIFIED_DELIVERY)
        assert _column(test_database_url, "offline_copies", "sha256") == text_column
        assert _column(test_database_url, "device_holdings", "sha256") == text_column
    finally:
        command.upgrade(config, "head")


# --- M21 T1 (owner 2026-11-03) ------------------------------------------------

BEFORE_M21 = VERIFIED_DELIVERY
M21_FINISHED_AT = "b1e5f2a8c4d0"
M21_REWATCHES = "c3a9d7e1f526"
M21_WALKS = "d4f8b2c6e937"
M21_DEMAND_SEED = "e5a1c9d3f748"
M21_PACK_PICKS = "f6b2d0e4a859"
M21_DRY_RUN_SEED = "a8c3e1f5b960"
M21_DROP_IS_DEMO = "91b56c5bdf4a"
M21_ABSENT_SINCE = "1e9bbaa45bb6"
#: The chain from the newest M21 revision back to the one before M21.
M21_CHAIN = (
    M21_ABSENT_SINCE,
    M21_DROP_IS_DEMO,
    M21_DRY_RUN_SEED,
    M21_PACK_PICKS,
    M21_DEMAND_SEED,
    M21_WALKS,
    M21_REWATCHES,
    M21_FINISHED_AT,
)
_M21_USER = "migration-m21@arc.test"


def _scalar(url: str, sql: str, params: dict[str, Any] | None = None) -> Any:
    async def run() -> Any:
        engine = create_async_engine(url, poolclass=NullPool)
        try:
            async with engine.connect() as connection:
                return (await connection.execute(text(sql), params or {})).scalar()
        finally:
            await engine.dispose()

    return asyncio.run(run())


def _m21_state(url: str) -> tuple[bool, ...]:
    """What of M21 (T1, T9's column drop, T10's ``absent_since``) is in the database,
    in chain order."""
    keys = set(_fetch_settings(url))
    return (
        _column(url, "watch_progress", "finished_at") is not None,
        bool(_column_types(url, "rewatches")),
        bool(_column_types(url, "walks")),
        "demand_max_open" in keys,
        bool(_column_types(url, "pack_picks")),
        "batch_sweep_dry_run" in keys,
        _column(url, "users", "is_demo") is None,
        _column(url, "pack_picks", "absent_since") is not None,
    )


def test_the_m21_revisions_are_the_head_and_a_straight_chain(test_database_url: str) -> None:
    """M21's chain is straight, M22's job control (T4) sits directly on it,
    T5's password resets on that, T6's ``wants.kept_at`` on that, and M23's
    device sessions (T1) on that."""
    script = ScriptDirectory.from_config(alembic_config(test_database_url))
    assert script.get_current_head() == M23_DEVICE_SESSIONS
    device_sessions = script.get_revision(M23_DEVICE_SESSIONS)
    assert device_sessions is not None and device_sessions.down_revision == M22_KEPT_AT
    kept = script.get_revision(M22_KEPT_AT)
    assert kept is not None and kept.down_revision == M22_PASSWORD_RESETS
    resets = script.get_revision(M22_PASSWORD_RESETS)
    assert resets is not None and resets.down_revision == M22_JOB_CONTROL
    job_control = script.get_revision(M22_JOB_CONTROL)
    assert job_control is not None and job_control.down_revision == M21_ABSENT_SINCE
    for revision, parent in zip(M21_CHAIN, (*M21_CHAIN[1:], BEFORE_M21), strict=True):
        found = script.get_revision(revision)
        assert found is not None and found.down_revision == parent


def test_the_m21_revisions_go_down_one_at_a_time_and_back_up(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """Each step down removes exactly its own change; the way up restores them all."""
    config = alembic_config(test_database_url)
    assert _m21_state(test_database_url) == (True,) * len(M21_CHAIN)
    try:
        # From M21's own head: the revisions after it are tested on their own.
        command.downgrade(config, M21_ABSENT_SINCE)
        for step in range(1, len(M21_CHAIN) + 1):
            command.downgrade(config, "-1")
            expected = (True,) * (len(M21_CHAIN) - step) + (False,) * step
            assert _m21_state(test_database_url) == expected, f"after {step} step(s) down"
        assert _scalar(test_database_url, "SELECT version_num FROM alembic_version") == BEFORE_M21

        command.upgrade(config, "head")

        assert _m21_state(test_database_url) == (True,) * len(M21_CHAIN)
        assert _diff(test_database_url) == []
    finally:
        command.upgrade(config, "head")


def test_the_m21_tables_and_indexes(pg_engine: AsyncEngine, test_database_url: str) -> None:
    url = test_database_url
    assert _column(url, "watch_progress", "finished_at") == ("timestamp with time zone", "YES")
    assert _column_types(url, "rewatches") == {
        "id": ("bigint", "NO"),
        "user_id": ("bigint", "NO"),
        "anime_id": ("bigint", "NO"),
        "started_at": ("timestamp with time zone", "NO"),
        "ended_at": ("timestamp with time zone", "YES"),
        "end_reason": ("character varying", "YES"),
    }
    assert _column_types(url, "walks") == {
        "user_id": ("bigint", "NO"),
        "anime_id": ("bigint", "NO"),
        "after_number": ("integer", "NO"),
        "touched_at": ("timestamp with time zone", "NO"),
    }
    assert _column_types(url, "pack_picks") == {
        "id": ("bigint", "NO"),
        "torrent_id": ("bigint", "NO"),
        "episode_id": ("bigint", "NO"),
        "reason": ("text", "NO"),
        "candidates": ("jsonb", "NO"),
        "created_at": ("timestamp with time zone", "NO"),
        "resolved_at": ("timestamp with time zone", "YES"),
        "resolution": ("character varying", "YES"),
        "picked_file_index": ("integer", "YES"),
        "resolved_by": ("bigint", "YES"),
        "absent_since": ("timestamp with time zone", "YES"),
    }

    rewatch_open = _index_definition(url, "rewatches", OPEN_REWATCH_INDEX)
    assert rewatch_open is not None
    assert "UNIQUE INDEX" in rewatch_open and "(user_id, anime_id)" in rewatch_open
    assert "WHERE (ended_at IS NULL)" in rewatch_open
    lookup = _index_definition(url, "rewatches", REWATCH_LOOKUP_INDEX)
    assert lookup is not None and "(user_id, anime_id, started_at)" in lookup

    pending = _index_definition(url, "pack_picks", PENDING_PACK_PICK_INDEX)
    assert pending is not None
    assert "UNIQUE INDEX" in pending and "(torrent_id, episode_id)" in pending
    assert "WHERE (resolved_at IS NULL)" in pending
    by_episode = _index_definition(url, "pack_picks", PACK_PICK_EPISODE_INDEX)
    assert by_episode is not None and "UNIQUE" not in by_episode

    assert _check_primary_key(url, "walks") == "PRIMARY KEY (user_id, anime_id)"


def _check_primary_key(url: str, table: str) -> str | None:
    return _scalar(
        url,
        "SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c "
        "JOIN pg_class t ON t.oid = c.conrelid WHERE t.relname = :table AND c.contype = 'p'",
        {"table": table},
    )


def _progress_rows(url: str) -> None:
    """One user, three episodes: completed, never completed, and completed-flag only."""
    _execute(
        url,
        "WITH u AS (INSERT INTO users (email, password_hash) VALUES (:email, 'x') RETURNING id), "
        "a AS (INSERT INTO anime (anilist_id, title_romaji) VALUES (989911, 'Migration M21') "
        "RETURNING id), "
        "e AS (INSERT INTO episodes (anime_id, number) SELECT a.id, n FROM a, "
        "generate_series(1, 3) AS n RETURNING id, number) "
        "INSERT INTO watch_progress (user_id, episode_id, position_s, completed, completed_at) "
        "SELECT u.id, e.id, 0, e.number <> 2, "
        "CASE e.number WHEN 1 THEN TIMESTAMPTZ '2026-10-01 20:00+00' END FROM u, e",
        {"email": _M21_USER},
    )


def _drop_m21_user(url: str) -> None:
    _execute(url, "DELETE FROM anime WHERE anilist_id = 989911")
    _execute(url, "DELETE FROM users WHERE email = :email", {"email": _M21_USER})


def test_finished_at_is_backfilled_from_completed_at(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """``finished_at = completed_at WHERE completed``; an unfinished row stays null."""
    config = alembic_config(test_database_url)
    try:
        command.downgrade(config, BEFORE_M21)
        _progress_rows(test_database_url)

        command.upgrade(config, M21_FINISHED_AT)

        async def run() -> dict[int, tuple[Any, Any, bool]]:
            engine = create_async_engine(test_database_url, poolclass=NullPool)
            try:
                async with engine.connect() as connection:
                    rows = await connection.execute(
                        text(
                            "SELECT e.number, p.completed_at, p.finished_at, p.completed "
                            "FROM watch_progress p JOIN episodes e ON e.id = p.episode_id "
                            "JOIN users u ON u.id = p.user_id WHERE u.email = :email"
                        ),
                        {"email": _M21_USER},
                    )
                    return {int(n): (c, f, bool(done)) for n, c, f, done in rows.all()}
            finally:
                await engine.dispose()

        found = asyncio.run(run())
        first, unwatched, flag_only = found[1], found[2], found[3]
        assert first[0] is not None and first[1] == first[0]
        assert unwatched == (None, None, False)
        # Completed with no recorded time: nothing to copy, so still null.
        assert flag_only == (None, None, True)
    finally:
        _drop_m21_user(test_database_url)
        command.upgrade(config, "head")


@pytest.mark.parametrize(
    ("key", "before", "revision", "hand_set"),
    [
        ("demand_max_open", M21_WALKS, M21_DEMAND_SEED, "0"),
        ("batch_sweep_dry_run", M21_PACK_PICKS, M21_DRY_RUN_SEED, "false"),
    ],
)
def test_the_m21_seeds_keep_a_value_set_by_hand(
    pg_engine: AsyncEngine,
    test_database_url: str,
    key: str,
    before: str,
    revision: str,
    hand_set: str,
) -> None:
    config = alembic_config(test_database_url)
    try:
        command.downgrade(config, before)
        assert key not in _fetch_settings(test_database_url)
        _execute(
            test_database_url,
            "INSERT INTO settings (key, value) VALUES (:key, CAST(:value AS jsonb))",
            {"key": key, "value": hand_set},
        )

        command.upgrade(config, revision)

        assert _fetch_settings(test_database_url)[key] == json.loads(hand_set)
    finally:
        command.upgrade(config, "head")
        _execute(
            test_database_url,
            "UPDATE settings SET value = CAST(:value AS jsonb) WHERE key = :key",
            {"key": key, "value": json.dumps(DEFAULT_SETTINGS[key])},
        )


_IS_DEMO_USER = "migration-is-demo@arc.test"


def test_dropping_users_is_demo_goes_up_and_down_and_keeps_the_rows(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """M21 R5: the column goes, no account does; the downgrade re-adds it false."""
    config = alembic_config(test_database_url)
    assert _column(test_database_url, "users", "is_demo") is None
    _execute(
        test_database_url,
        "INSERT INTO users (email, password_hash) VALUES (:email, 'x')",
        {"email": _IS_DEMO_USER},
    )
    count = "SELECT count(*) FROM users WHERE email = :email"
    try:
        command.downgrade(config, M21_DRY_RUN_SEED)
        assert _column(test_database_url, "users", "is_demo") == ("boolean", "NO")
        flag = "SELECT is_demo FROM users WHERE email = :email"
        assert _scalar(test_database_url, flag, {"email": _IS_DEMO_USER}) is False
        _execute(
            test_database_url,
            "UPDATE users SET is_demo = true WHERE email = :email",
            {"email": _IS_DEMO_USER},
        )

        command.upgrade(config, M21_DROP_IS_DEMO)

        assert _column(test_database_url, "users", "is_demo") is None
        assert _scalar(test_database_url, count, {"email": _IS_DEMO_USER}) == 1
    finally:
        command.upgrade(config, "head")
        _execute(
            test_database_url, "DELETE FROM users WHERE email = :email", {"email": _IS_DEMO_USER}
        )


# --- M22 T4: job control (spec FR-D6) -----------------------------------------

M22_JOB_CONTROL = "0996697f79a9"


def _job_control_state(url: str) -> tuple[Any, ...]:
    return (
        _column(url, "jobs", "stop_requested_at"),
        _column(url, "jobs", "stop_requested_by"),
        _column(url, "jobs", "log_tail"),
        _column_types(url, "job_type_pauses"),
        _index_definition(url, "jobs", "ix_jobs_type_last_run"),
        _index_definition(url, "jobs", "ix_jobs_stop_requested_by"),
    )


def test_the_job_control_revision_goes_up_and_down(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """Three nullable ``jobs`` columns and ``job_type_pauses``; reversible, and
    the models agree with the result."""
    config = alembic_config(test_database_url)
    up = (
        ("timestamp with time zone", "YES"),
        ("bigint", "YES"),
        ("text", "YES"),
        {
            "type": ("character varying", "NO"),
            "paused_at": ("timestamp with time zone", "NO"),
            "paused_by": ("bigint", "YES"),
        },
        "CREATE INDEX ix_jobs_type_last_run ON public.jobs USING btree "
        "(type, finished_at DESC NULLS LAST, id DESC) "
        "WHERE ((status)::text = ANY ((ARRAY['done'::character varying, "
        "'failed'::character varying])::text[]))",
        "CREATE INDEX ix_jobs_stop_requested_by ON public.jobs USING btree (stop_requested_by)",
    )
    assert _job_control_state(test_database_url) == up
    try:
        command.downgrade(config, M21_ABSENT_SINCE)
        assert _job_control_state(test_database_url) == (None, None, None, {}, None, None)
        command.upgrade(config, M22_JOB_CONTROL)
        assert _job_control_state(test_database_url) == up
        # The models describe head, not this revision: diff once at head.
        command.upgrade(config, "head")
        assert _diff(test_database_url) == []
    finally:
        command.upgrade(config, "head")


# --- M22 T5: password resets and emailed invites (spec FR-E2, FR-E3) ----------

M22_PASSWORD_RESETS = "48d8ce63ddee"


def _password_reset_state(url: str) -> tuple[Any, ...]:
    return (
        _column_types(url, "password_resets"),
        _column(url, "invites", "sent_at"),
        _column(url, "invites", "emailed"),
        _index_definition(url, "password_resets", "ix_password_resets_user_id"),
        _index_definition(url, "password_resets", "ix_password_resets_created_by"),
        _index_definition(url, "password_resets", "uq_password_resets_token_hash"),
    )


def test_the_password_reset_revision_goes_up_and_down(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """``password_resets`` (nullable unique ``token_hash``, ``revoked_at``),
    ``invites.sent_at`` and ``invites.emailed``; reversible, and the models
    agree with the result."""
    config = alembic_config(test_database_url)
    up = (
        {
            "id": ("bigint", "NO"),
            "user_id": ("bigint", "NO"),
            "token_hash": ("character varying", "YES"),
            "created_at": ("timestamp with time zone", "NO"),
            "expires_at": ("timestamp with time zone", "NO"),
            "used_at": ("timestamp with time zone", "YES"),
            "revoked_at": ("timestamp with time zone", "YES"),
            "sent_at": ("timestamp with time zone", "YES"),
            "created_by": ("bigint", "YES"),
            "delivery": ("character varying", "NO"),
        },
        ("timestamp with time zone", "YES"),
        ("boolean", "NO"),
        "CREATE INDEX ix_password_resets_user_id ON public.password_resets USING btree (user_id)",
        "CREATE INDEX ix_password_resets_created_by ON public.password_resets "
        "USING btree (created_by)",
        "CREATE UNIQUE INDEX uq_password_resets_token_hash ON public.password_resets "
        "USING btree (token_hash)",
    )
    assert _password_reset_state(test_database_url) == up
    try:
        command.downgrade(config, M22_JOB_CONTROL)
        assert _password_reset_state(test_database_url) == ({}, None, None, None, None, None)
        command.upgrade(config, M22_PASSWORD_RESETS)
        assert _password_reset_state(test_database_url) == up
        # The models describe head, not this revision: diff once at head.
        command.upgrade(config, "head")
        assert _diff(test_database_url) == []
    finally:
        command.upgrade(config, "head")


# --- M22 T6: wants.kept_at and keep_max_open (spec FR-A17) -------------------

M22_KEPT_AT = "658851e3b349"
#: M23 T1: ``sessions`` gains kind, device_id, label, created_at, last_seen_at
#: and ref (tested in ``test_device_sessions_migration.py``).
M23_DEVICE_SESSIONS = "90bf3dfe37c8"


def _kept_at_state(url: str) -> tuple[Any, ...]:
    return (_column(url, "wants", "kept_at"), _fetch_settings(url).get("keep_max_open"))


def test_the_kept_at_revision_goes_up_and_down(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    """``wants.kept_at`` (nullable timestamptz) and the ``keep_max_open`` seed;
    reversible, a value set by hand survives a re-run of the seed, and the
    models agree with the result."""
    config = alembic_config(test_database_url)
    up = (("timestamp with time zone", "YES"), 5)
    assert _kept_at_state(test_database_url) == up
    try:
        command.downgrade(config, M22_PASSWORD_RESETS)
        assert _kept_at_state(test_database_url) == (None, None)
        _execute(
            test_database_url,
            "INSERT INTO settings (key, value) VALUES ('keep_max_open', '9'::jsonb)",
        )
        command.upgrade(config, M22_KEPT_AT)
        assert _kept_at_state(test_database_url) == (("timestamp with time zone", "YES"), 9)
        command.upgrade(config, "head")
        assert _diff(test_database_url) == []
    finally:
        _execute(
            test_database_url, "UPDATE settings SET value = '5'::jsonb WHERE key = 'keep_max_open'"
        )
        command.upgrade(config, "head")
