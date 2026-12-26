"""The nullable rewrite in ``scripts/export_openapi.py`` (M23).

Pydantic renders ``X | None`` as ``anyOf: [X, {"type": "null"}]``, which the
Swift generator cannot read; ``normalise()`` folds the ``null`` member into the
schema's ``type``. No database or network is needed.
"""

from __future__ import annotations

import copy
import importlib.util
import json
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

_SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "export_openapi.py"

NULL = {"type": "null"}


def _load() -> ModuleType:
    spec = importlib.util.spec_from_file_location("export_openapi_nullable", _SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


export = _load()


def _normalise(node: Any) -> Any:
    return export.normalise(node)


def test_nullable_scalar_joins_the_type() -> None:
    node = {"anyOf": [{"type": "string", "maxLength": 64}, NULL], "title": "Label"}
    assert _normalise(node) == {"type": ["string", "null"], "maxLength": 64, "title": "Label"}


def test_null_first_is_the_same_as_null_last() -> None:
    a = _normalise({"anyOf": [NULL, {"type": "integer"}], "title": "N"})
    b = _normalise({"anyOf": [{"type": "integer"}, NULL], "title": "N"})
    assert a == b == {"type": ["integer", "null"], "title": "N"}


def test_nullable_ref_keeps_the_ref() -> None:
    node = {"anyOf": [{"$ref": "#/components/schemas/ListEntryOut"}, NULL]}
    assert _normalise(node) == {"$ref": "#/components/schemas/ListEntryOut", "type": "null"}


def test_nullable_ref_keeps_its_siblings() -> None:
    node = {
        "anyOf": [{"$ref": "#/components/schemas/ListStatus"}, NULL],
        "description": "The entry's status.",
        "default": None,
    }
    assert _normalise(node) == {
        "$ref": "#/components/schemas/ListStatus",
        "type": "null",
        "description": "The entry's status.",
        "default": None,
    }


def test_nullable_array_keeps_its_items() -> None:
    node = {
        "anyOf": [
            {"type": "array", "items": {"$ref": "#/components/schemas/X"}, "maxItems": 3},
            NULL,
        ],
        "title": "Xs",
    }
    assert _normalise(node) == {
        "type": ["array", "null"],
        "items": {"$ref": "#/components/schemas/X"},
        "maxItems": 3,
        "title": "Xs",
    }


def test_nullable_enum_does_not_gain_a_null_value() -> None:
    # A null in ``enum`` would make the generator add a spurious "" case;
    # nullability rides on ``type`` alone.
    node = {"anyOf": [{"type": "string", "enum": ["arc", "progress"]}, NULL], "title": "Source"}
    assert _normalise(node) == {
        "type": ["string", "null"],
        "enum": ["arc", "progress"],
        "title": "Source",
    }


def test_nullable_object_with_additional_properties() -> None:
    node = {"anyOf": [{"type": "object", "additionalProperties": {"type": "integer"}}, NULL]}
    assert _normalise(node) == {
        "type": ["object", "null"],
        "additionalProperties": {"type": "integer"},
    }


def test_member_already_listing_null_is_not_doubled() -> None:
    node = {"anyOf": [{"type": ["string", "null"]}, NULL]}
    assert _normalise(node) == {"type": ["string", "null"]}


def test_more_than_two_members_keep_the_others_in_any_of() -> None:
    a = {"type": "string"}
    b = {"type": "integer", "minimum": 0}
    c = {"$ref": "#/components/schemas/Y"}
    node = {"anyOf": [a, NULL, b, c], "title": "Mixed"}
    assert _normalise(node) == {"anyOf": [a, b, c], "type": "null", "title": "Mixed"}


def test_nested_nullables_are_rewritten() -> None:
    node = {
        "type": "object",
        "properties": {
            "inner": {
                "anyOf": [
                    {
                        "type": "object",
                        "properties": {"n": {"anyOf": [{"type": "integer"}, NULL]}},
                    },
                    NULL,
                ]
            },
            "items": {
                "type": "array",
                "items": {"anyOf": [{"$ref": "#/components/schemas/Z"}, NULL]},
            },
        },
    }
    assert _normalise(node) == {
        "type": "object",
        "properties": {
            "inner": {
                "type": ["object", "null"],
                "properties": {"n": {"type": ["integer", "null"]}},
            },
            "items": {
                "type": "array",
                "items": {"$ref": "#/components/schemas/Z", "type": "null"},
            },
        },
    }


def test_integer_bounds_are_still_normalised_inside_a_nullable() -> None:
    node = {"anyOf": [{"type": "integer", "minimum": 1.0, "maximum": 9.223372036854776e18}, NULL]}
    out = _normalise(node)
    assert out == {"type": ["integer", "null"], "minimum": 1, "maximum": 2**63 - 1}
    assert type(out["minimum"]) is int


def test_non_nullable_schemas_are_untouched() -> None:
    node = {
        "type": "object",
        "required": ["loc"],
        "properties": {
            "loc": {"type": "array", "items": {"anyOf": [{"type": "string"}, {"type": "integer"}]}},
            "ref": {"$ref": "#/components/schemas/A"},
            "name": {"type": "string", "title": "Name"},
            "pick": {
                "oneOf": [{"$ref": "#/components/schemas/B"}, {"$ref": "#/components/schemas/C"}]
            },
        },
    }
    original = copy.deepcopy(node)
    assert _normalise(node) == original
    assert node == original  # the input is not mutated


def test_the_rewrite_is_idempotent() -> None:
    nodes = [
        {"anyOf": [{"type": "string"}, NULL]},
        {"anyOf": [{"$ref": "#/components/schemas/A"}, NULL], "title": "A"},
        {"anyOf": [{"type": "array", "items": {"type": "integer"}}, NULL]},
        {"anyOf": [{"type": "string", "enum": ["a"]}, NULL]},
        {"anyOf": [{"type": "string"}, {"type": "integer"}, NULL]},
    ]
    for node in nodes:
        once = _normalise(node)
        assert _normalise(once) == once


def test_the_export_is_idempotent_and_has_no_null_member_left() -> None:
    spec = json.loads(export.render())
    assert export.normalise(spec) == spec
    text = json.dumps(spec)
    assert '{"type": "null"}' not in text


def test_a_sibling_type_beside_a_nullable_any_of_is_refused() -> None:
    with pytest.raises(ValueError, match="sibling type"):
        _normalise({"anyOf": [{"type": "string"}, NULL], "type": "string"})


def test_a_member_clashing_with_a_sibling_is_refused() -> None:
    with pytest.raises(ValueError, match="clashes with siblings"):
        _normalise({"anyOf": [{"type": "string", "title": "A"}, NULL], "title": "B"})
