"""``ios/openapi.json`` must match the app's current schema (M23 T2).

The iOS project generates Swift types from that file. When it drifts, run
``make ios-openapi`` and commit the result. The "docs are off in production"
check lives in ``test_health.py::test_the_docs_are_off_in_production``.
No database or network is needed.
"""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType

_SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "export_openapi.py"


def _load() -> ModuleType:
    spec = importlib.util.spec_from_file_location("export_openapi", _SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


export = _load()


def test_ios_openapi_is_current() -> None:
    on_disk = export.OUTPUT.read_text(encoding="utf-8")
    assert on_disk == export.render(), "ios/openapi.json is stale: run `make ios-openapi`"


def test_huge_integer_bound_is_clamped_to_int64() -> None:
    out = export.normalise({"type": "integer", "maximum": 9.223372036854776e18})
    assert out["maximum"] == 2**63 - 1
    assert isinstance(out["maximum"], int)


def test_whole_float_on_integer_schema_becomes_int() -> None:
    out = export.normalise({"type": "integer", "minimum": 1.0, "exclusiveMaximum": 10.0})
    assert out == {"type": "integer", "minimum": 1, "exclusiveMaximum": 10}
    assert type(out["minimum"]) is int


def test_float_on_number_schema_is_left_alone() -> None:
    node = {"type": "number", "minimum": 1.0, "maximum": 9.223372036854776e18}
    out = export.normalise(node)
    assert out == node
    assert isinstance(out["minimum"], float)


def test_nested_schemas_are_normalised() -> None:
    node = {
        "components": {
            "schemas": {
                "A": {
                    "properties": {"n": {"type": "integer", "minimum": 0.0}},
                    "anyOf": [{"type": "integer", "maximum": 5.0}, {"type": "null"}],
                }
            }
        }
    }
    out = export.normalise(node)
    a = out["components"]["schemas"]["A"]
    assert type(a["properties"]["n"]["minimum"]) is int
    # The nullable anyOf is folded into ``type`` first (test_openapi_nullable.py).
    assert a["type"] == ["integer", "null"]
    assert type(a["maximum"]) is int


def test_non_whole_floats_are_left_alone() -> None:
    node = {"type": "integer", "minimum": 1.5}
    assert export.normalise(node) == node
