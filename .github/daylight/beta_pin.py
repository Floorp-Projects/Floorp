# SPDX-License-Identifier: MPL-2.0
"""Only accept an exact, reviewed Firefox Beta snapshot."""
import json
from pathlib import Path
import re


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Daylight Beta pin contains a duplicate field")
        result[key] = value
    return result


def validate(pin):
    if not isinstance(pin, dict) or set(pin) != {"version", "display", "commit", "tree", "combined"}:
        raise ValueError("Invalid Daylight Beta pin")
    version = pin["version"]
    valid = (isinstance(version, str) and re.fullmatch(r"[1-9][0-9]{1,3}\.0", version)
             and isinstance(pin["display"], str)
             and re.fullmatch(re.escape(version) + r"b[1-9][0-9]*", pin["display"])
             and all(isinstance(pin[k], str) and re.fullmatch(r"(?!0{40})[0-9a-f]{40}", pin[k])
                     for k in ("commit", "tree", "combined")))
    if not valid:
        raise ValueError("Invalid Daylight Beta pin")
    return pin


def parse(data):
    return validate(json.loads(data, object_pairs_hook=unique_object))


PIN = parse(Path(__file__).with_name("beta.json").read_bytes())
