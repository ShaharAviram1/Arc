"""The device sessions revision (M23 T1): backfill, constraints, and its downgrade.

Synchronous, like ``test_migrations.py``: Alembic's ``env.py`` runs
``asyncio.run`` and cannot nest inside pytest-asyncio's loop. The round trip
of the whole history and the model/migration agreement are already checked
there; this file covers what is particular to this revision.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from alembic.script import ScriptDirectory
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine
from sqlalchemy.pool import NullPool

from alembic import command
from tests.conftest import alembic_config

pytestmark = pytest.mark.pg

DEVICE_SESSIONS = "90bf3dfe37c8"
BEFORE = "658851e3b349"


def _run(url: str, sql: str, params: dict[str, Any] | None = None) -> list[Any]:
    async def run() -> list[Any]:
        engine = create_async_engine(url, poolclass=NullPool)
        try:
            async with engine.begin() as connection:
                result = await connection.execute(text(sql), params or {})
                return list(result.all()) if result.returns_rows else []
        finally:
            await engine.dispose()

    return asyncio.run(run())


def _columns(url: str) -> set[str]:
    rows = _run(
        url, "SELECT column_name FROM information_schema.columns WHERE table_name = 'sessions'"
    )
    return {str(row[0]) for row in rows}


def test_the_revision_is_the_single_head_on_the_previous_one(test_database_url: str) -> None:
    script = ScriptDirectory.from_config(alembic_config(test_database_url))
    assert script.get_heads() == [DEVICE_SESSIONS]
    revision = script.get_revision(DEVICE_SESSIONS)
    assert revision is not None
    assert revision.down_revision == BEFORE


def test_upgrade_backfills_and_downgrade_drops_device_sessions(
    pg_engine: AsyncEngine, test_database_url: str
) -> None:
    url = test_database_url
    config = alembic_config(url)
    try:
        command.downgrade(config, BEFORE)
        assert "ref" not in _columns(url)
        _run(
            url,
            "INSERT INTO users (email, password_hash, role, is_active, timezone) "
            "VALUES ('mig@arc.test', 'x', 'user', true, 'UTC')",
        )
        user_id = _run(url, "SELECT id FROM users WHERE email = 'mig@arc.test'")[0][0]
        for key in ("old-a", "old-b"):
            _run(
                url,
                "INSERT INTO sessions (id, user_id, expires_at) "
                "VALUES (:id, :user, now() + interval '1 day')",
                {"id": key, "user": user_id},
            )

        command.upgrade(config, DEVICE_SESSIONS)

        rows = _run(
            url,
            "SELECT kind, device_id, label, ref, created_at, last_seen_at FROM sessions "
            "ORDER BY id",
        )
        assert len(rows) == 2
        for kind, device_id, label, ref, created, seen in rows:
            assert (kind, device_id, label) == ("browser", None, None)
            assert len(ref) == 32 and all(char in "0123456789abcdef" for char in ref)
            assert created is not None and seen is not None
        assert rows[0][3] != rows[1][3]

        # A device row must name its device, a browser row must not, and one
        # (user, device) has one session.
        insert = (
            "INSERT INTO sessions (id, user_id, expires_at, kind, device_id, ref) "
            "VALUES (:id, :user, now(), :kind, :device, :ref)"
        )
        device = "0f8fad5b-d9cb-469f-a165-70867728950e"
        _run(url, insert, {"id": "d1", "user": user_id, "kind": "device", "device": device,
                           "ref": "1" * 32})  # fmt: skip
        for params in (
            {"id": "d2", "kind": "device", "device": None, "ref": "2" * 32},
            {"id": "d3", "kind": "browser", "device": device, "ref": "3" * 32},
            {"id": "d4", "kind": "device", "device": device, "ref": "4" * 32},
            {"id": "d5", "kind": "device", "device": "x", "ref": "1" * 32},
        ):
            with pytest.raises(IntegrityError):
                _run(url, insert, {"user": user_id, **params})

        command.downgrade(config, BEFORE)
        remaining = _run(url, "SELECT id FROM sessions ORDER BY id")
        assert [row[0] for row in remaining] == ["old-a", "old-b"]
    finally:
        command.upgrade(config, "head")
        _run(url, "TRUNCATE TABLE sessions, users RESTART IDENTITY CASCADE")
