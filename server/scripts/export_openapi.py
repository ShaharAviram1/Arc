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


def normalise(node: Any) -> Any:
    """Return a copy of ``node`` with whole-number floats on integer schemas as ints."""
    if isinstance(node, dict):
        out = {key: normalise(value) for key, value in node.items()}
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
