# SPDX-License-Identifier: MPL-2.0
"""Pull only signed lab outputs. No lab command, host or key comes from a PR."""
import os
import re

from cases import require
from contract import DAYLIGHT, batch, binding, digest, positive
from pr_build import github_api
from transport import RESULT_LIMIT, download, unpack


def key():
    value = os.environ.get("QA_DEVICE_PUBLIC_KEY", "")
    require(re.fullmatch("[0-9a-f]{64}", value), "Daylight hardware verifier is not configured")
    return value


def requested(plan):
    if plan["mode"] == "pr" and "feedback" in plan:
        for target in sorted(plan["candidates"]):
            for item in batch(plan, target):
                if item["automation"] == "device":
                    require(item["key"] in DAYLIGHT and item["required"] is True,
                            "Unexpected device request")
                    yield target, item


def receipt(plan, target, item):
    identity = binding(plan, target, item)
    name = "qa-device-" + digest(identity)
    found = github_api("actions/artifacts?name=" + name)
    require(found["total_count"] == len(found["artifacts"]) == 1,
            "Missing or ambiguous signed device evidence")
    artifact, = found["artifacts"]
    run = artifact["workflow_run"]
    require(artifact["name"] == name and artifact["expired"] is False and
            positive(artifact["id"]) and positive(artifact["size_in_bytes"]) and
            artifact["size_in_bytes"] <= RESULT_LIMIT and positive(run["id"]) and
            run["id"] != plan["run"] and run["head_sha"] == plan["base"] and
            run["head_branch"] == "main" and
            re.fullmatch("sha256:[0-9a-f]{64}", artifact["digest"]),
            "Invalid device evidence source")
    return dict(artifact=artifact["id"], digest=artifact["digest"], run=run["id"],
                size=artifact["size_in_bytes"], signer=key())


def collect(plan, roots=None):
    records = {}
    size = 0
    for target, item in requested(plan):
        key()  # Fail before fetching anything when the external lab is unavailable.
        label = target + "/" + item["key"]
        ref = receipt(plan, target, item)
        require(label not in records and all(x["artifact"] != ref["artifact"] for x in records.values()),
                "Repeated device artifact")
        records[label] = ref
        size += ref["size"]
        require(size <= 256 * 1024**2, "Excessive device evidence")
        if roots is not None:
            folder = roots[target] / item["key"]
            folder.mkdir()
            archive = folder.with_name(item["key"] + ".zip")
            download(f"actions/artifacts/{ref['artifact']}/zip", archive, ref["digest"][7:], RESULT_LIMIT)
            require(archive.stat().st_size == ref["size"], "Changed device evidence")
            unpack(archive, folder, RESULT_LIMIT)
    return records
