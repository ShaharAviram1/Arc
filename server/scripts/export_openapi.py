"""Export the server's OpenAPI schema to ``ios/openapi.json`` (M23).

The iOS project generates its Swift types from that file. Run it with
``make ios-openapi`` (from ``server/``: ``uv run python scripts/export_openapi.py``).
``--check`` writes nothing and exits 1 when the file on disk is stale; the
server test suite runs the same comparison.

The app is built in-process with development settings and no ``.env`` file, so
the output does not depend on the machine it was produced on.

Integer bounds are normalised: Pydantic renders ``le=2**63-1`` as the float
``9.223372036854776e+18`` and ``ge=1`` as ``1.0``, which the Swift generator
refuses on an integer schema ("Expected an Integer literal"). Whole-number
floats on an integer schema become ints, clamped to the signed 64-bit range.

Nullable shapes are rewritten. Pydantic renders ``X | None`` as
``anyOf: [X, {"type": "null"}]``; the generator skips the ``null`` member
("Schema \"null\" is not supported") and so drops the property or wraps it in
an ``anyOf`` struct. It reads nullability (OpenAPIKit's ``CoreContext``) from
``null`` in a schema's ``type``, and makes a nullable schema an optional, which
decodes both an absent key and an explicit JSON ``null`` (the generator's
docs, "Handling nullable schemas"). So the ``null`` member is removed and:

- one other member with a ``type``: ``"null"`` joins its ``type``
  (``{"type": ["string", "null"], ...}``); an ``enum`` keeps its values
  (adding ``null`` to it would make the generator add a spurious ``""`` case);
- one other member that is a ``$ref``: ``{"$ref": ..., "type": "null"}``,
  which is how OpenAPIKit itself writes a nullable reference;
- two or more other members: they stay in ``anyOf``, with ``"type": "null"``
  beside it, which OpenAPIKit again reads as a nullable ``anyOf``.

Siblings of the ``anyOf`` (``title``, ``description``, ``default``) are kept.
This file is generator input: the server's own ``/openapi.json`` is unchanged.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from arc.config import Settings
from arc.main import create_app

INT64_MIN = -(2**63)
INT64_MAX = 2**63 - 1
BOUND_KEYS = ("minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf")

#: ``<repo>/ios/openapi.json``.
OUTPUT = Path(__file__).resolve().parents[2] / "ios" / "openapi.json"


def _is_integer_schema(node: dict[str, Any]) -> bool:
    kind = node.get("type")
    return kind == "integer" or (isinstance(kind, list) and "integer" in kind)


def _is_null_schema(node: Any) -> bool:
    return isinstance(node, dict) and node == {"type": "null"}


def _with_null_type(node: dict[str, Any]) -> dict[str, Any]:
    """``node`` with ``"null"`` added to its ``type`` (or as its ``type``)."""
    out = dict(node)
    kind = out.get("type")
    if kind is None:
        out["type"] = "null"
    elif isinstance(kind, list):
        if "null" not in kind:
            out["type"] = [*kind, "null"]
    elif kind != "null":
        out["type"] = [kind, "null"]
    return out


def _rewrite_nullable(node: dict[str, Any]) -> dict[str, Any]:
    """Fold a ``{"type": "null"}`` member of ``anyOf`` into the schema's ``type``.

    See the module docstring for the shapes. A node without such a member is
    returned unchanged, so the rewrite is idempotent.
    """
    members = node.get("anyOf")
    if not isinstance(members, list) or not any(_is_null_schema(m) for m in members):
        return node
    rest = [m for m in members if not _is_null_schema(m)]
    siblings = {key: value for key, value in node.items() if key != "anyOf"}
    if "type" in siblings:
        raise ValueError(f"anyOf with a null member and a sibling type: {node!r}")
    if len(rest) == 1 and isinstance(rest[0], dict):
        (only,) = rest
        clash = sorted(key for key in only if key in siblings and siblings[key] != only[key])
        if clash:
            raise ValueError(f"nullable anyOf member clashes with siblings on {clash}: {node!r}")
        if "$ref" in only or "type" in only:
            return _with_null_type({**siblings, **only})
    if not rest:
        return {**siblings, "type": "null"}
    return _with_null_type({**siblings, "anyOf": rest})


def normalise(node: Any) -> Any:
    """Return a copy of ``node`` rewritten for the Swift generator.

    Nullable ``anyOf`` shapes are folded into ``type`` and whole-number floats
    on integer schemas become ints (module docstring).
    """
    if isinstance(node, dict):
        out = _rewrite_nullable({key: normalise(value) for key, value in node.items()})
        if _is_integer_schema(out):
            for key in BOUND_KEYS:
                value = out.get(key)
                if isinstance(value, float) and value.is_integer():
                    out[key] = max(INT64_MIN, min(INT64_MAX, int(value)))
        return out
    if isinstance(node, list):
        return [normalise(value) for value in node]
    return node


def render() -> str:
    """The exact text ``ios/openapi.json`` should hold."""
    settings = Settings(_env_file=None, env="dev")  # type: ignore[call-arg]
    spec = normalise(create_app(settings).openapi())
    return json.dumps(spec, sort_keys=True, indent=2) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0] if __doc__ else None)
    parser.add_argument("--check", action="store_true", help="exit 1 if the file is stale")
    args = parser.parse_args(argv)

    text = render()
    current = OUTPUT.read_text(encoding="utf-8") if OUTPUT.exists() else None
    if args.check:
        if current != text:
            print("ios/openapi.json is stale: run `make ios-openapi`", file=sys.stderr)
            return 1
        return 0
    if current != text:
        OUTPUT.write_text(text, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
