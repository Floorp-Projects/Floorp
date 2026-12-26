# SPDX-License-Identifier: MPL-2.0
"""Canonical public release-feed asset handed to the keyless Daylight consumer."""
import hashlib
import json
import re

import fortnight as release
import update_feed
from check import require

SCHEMA = "floorp-daylight-release-feed-v1"
ASSET = release.FEED_ASSET
LIMIT = 64 * 1024
PROOF_PREFIX = "daylight-feed-proof-v1-"
SHA256 = re.compile(r"sha256:[0-9a-f]{64}")


def proof_name(release_id):
    require(type(release_id) is int and release_id > 0, "Invalid release ID")
    return f"{PROOF_PREFIX}{release_id}.json"


def _unique(pairs):
    keys = [key for key, _value in pairs]
    require(len(set(keys)) == len(keys), "Repeated JSON object key")
    return dict(pairs)


def canonical(value):
    return json.dumps(value, sort_keys=True, allow_nan=False, separators=(",", ":"),
                      ensure_ascii=False).encode("utf-8")


def product_files(files):
    require(type(files) is dict and files.keys() == release.FILES,
            "Release feed must describe exactly the six approved product assets")
    rows = {}
    for name, row in files.items():
        require(type(row) is list and len(row) in (2, 3),
                f"Invalid file inventory row for {name}")
        if len(row) == 3:
            _asset_id, size, digest = row
        else:
            size, digest = row
        require(type(size) is int and size > 0 and type(digest) is str and SHA256.fullmatch(digest),
                f"Invalid file inventory row for {name}")
        rows[name] = [size, digest]
    return rows


def require_endpoint_sizes(files, feed):
    for path, entry in feed["endpoints"].items():
        offer = update_feed.parse_offer(entry["xml"].encode())
        require(int(offer["patchSize"]) == files[entry["asset"]][0],
                f"Endpoint XML size differs from public file inventory for {path}")


def build(release_id, commit, files, feed):
    require(type(release_id) is int and release_id > 0, "Invalid release ID")
    require(type(commit) is str and re.fullmatch(r"[0-9a-f]{40}", commit),
            "Release feed commit must be a full SHA")
    rows = product_files(files)
    update_feed.validate(feed)
    require_endpoint_sizes(rows, feed)
    value = {
        "schema": SCHEMA,
        "release": release_id,
        "commit": commit,
        "files": rows,
        "update_feed": feed,
    }
    raw = canonical(value)
    require(len(raw) <= LIMIT, "Release feed exceeds 64 KiB")
    return raw


def validate(raw):
    require(type(raw) is bytes and 0 < len(raw) <= LIMIT, "Release feed is missing or exceeds 64 KiB")
    try:
        text = raw.decode("utf-8", "strict")
        value = json.loads(text, object_pairs_hook=_unique,
                           parse_constant=lambda constant: (_ for _ in ()).throw(ValueError("Invalid JSON constant")))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("Release feed is not strict UTF-8 JSON") from error
    require(type(value) is dict and set(value) == {"schema", "release", "commit", "files", "update_feed"},
            "Invalid release feed top-level object")
    require(value["schema"] == SCHEMA, "Unexpected release feed schema")
    require(type(value["release"]) is int and value["release"] > 0, "Invalid release ID")
    require(type(value["commit"]) is str and re.fullmatch(r"[0-9a-f]{40}", value["commit"]),
            "Release feed commit must be a full SHA")
    require(product_files(value["files"]) == value["files"], "Invalid release feed file inventory")
    update_feed.validate(value["update_feed"])
    require_endpoint_sizes(value["files"], value["update_feed"])
    require(canonical(value) == raw, "Release feed is not canonical sorted compact JSON")
    return value


def exact(raw, release_id, commit, files, feed):
    validate(raw)
    return raw == build(release_id, commit, files, feed)


def digest(raw):
    validate(raw)
    return hashlib.sha256(raw).hexdigest()
