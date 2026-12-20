# SPDX-License-Identifier: MPL-2.0
"""Only accept an exact, reviewed Firefox Beta snapshot."""
import json
from pathlib import Path
import re


def validate(pin):
    if (set(pin) != {"version", "display", "commit", "tree", "combined"}
            or not re.fullmatch(r"[1-9][0-9]{1,3}\.0", pin["version"])
            or not re.fullmatch(re.escape(pin["version"]) + r"b[1-9][0-9]*", pin["display"])
            or not all(re.fullmatch(r"(?!0{40})[0-9a-f]{40}", pin[k])
                       for k in ("commit", "tree", "combined"))):
        raise ValueError("Invalid Daylight Beta pin")
    return pin


PIN = validate(json.loads(Path(__file__).with_name("beta.json").read_bytes()))
