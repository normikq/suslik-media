"""Validate Russian translation files before JSON parsers silently drop duplicate keys."""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FILES = (
    "desktop-qt/resources/strings/ru.json",
    "android/app/src/main/assets/strings/ru.json",
    "tizen/locales/ru.json",
    "website/public/activity/ru.json",
)


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate key {key!r}")
        result[key] = value
    return result


def validate(value, key):
    if isinstance(value, dict) and value:
        for name, child in value.items():
            validate(child, f"{key}.{name}")
    elif not isinstance(value, str) or not value.strip():
        raise ValueError(f"{key} is empty or not a string")
    elif re.search(r"[{}]", re.sub(r"\{[a-zA-Z_0-9]+\}", "", value)):
        raise ValueError(f"{key} has a malformed placeholder")


for file in FILES:
    try:
        validate(json.loads((ROOT / file).read_text(encoding="utf-8"), object_pairs_hook=unique), file)
    except ValueError as error:
        raise SystemExit(f"{file}: {error}") from error
