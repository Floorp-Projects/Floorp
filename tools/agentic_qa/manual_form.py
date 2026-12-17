# SPDX-License-Identifier: MPL-2.0
"""Offline worksheets for planned manual cases. Never posts or approves evidence."""
import argparse
import base64
import json
from pathlib import Path

import contract as qa
from cases import require


PREFIX = "floorp-qa-v1\n"
COMMENT_LIMIT = 65535


def worksheet(plan, target, item):
    key = item["key"]
    require(item["automation"] == "manual" and item["required"] is True
            and target in item["targets"] and target in plan["candidates"], "Not a required manual case")
    build = dict.fromkeys("version floorp_version build_id platform_id build_id2 abi sha256".split())
    form = dict(binding=qa.digest(qa.binding(plan, target, item)), target=target, running=build,
                status=None, observed=None, measured=dict.fromkeys(item["expect"]), screenshot="contact.png")
    if item["fixture"] == "previous-stable":
        form["previous_running"] = build.copy()
    if key == "workspaces.reopen-recent-backup":
        require(key not in qa.CHECKPOINTS, "Conflicting reopen stage contracts")
        form["stages"] = dict.fromkeys(qa.REOPEN_STAGES)
    elif key in qa.CHECKPOINTS:
        stages = form["stages"] = dict.fromkeys(qa.CHECKPOINTS[key])
        if key == "workspaces.container-history":
            stages.update(saved_sha256=None, reopened_sha256=None)
        if key == "pwa.reset-deleted-container":
            stages.update(created_container=None, saved_container=None)
        form["views"] = {name: f"view-{name}.png" for name in qa.CHECKPOINT_VIEWS[key].split()}
    if key in {"workspaces.reopen-recent-backup", "workspaces.upgrade-workspace-backup"}:
        form["history"] = dict(click_ms=None, saved_sha256=None, reopened_sha256=None,
                               back="back.png", forward="forward.png")
    if key in qa.DAYLIGHT:
        form["views"] = dict(baseline="baseline.png", results="results.png")
        form["stages"] = {
            name: dict.fromkeys("status artifact input_sha256 before after log_sha256".split())
            for name in qa.daylight_checks(key, target)
        }
    return form


def fill(template, actual, images):
    if isinstance(template, dict):
        require(isinstance(actual, dict) and actual.keys() == template.keys(), "Unexpected worksheet fields")
        return {key: fill(value, actual[key], images) for key, value in template.items()}
    if template is None:
        require(actual is not None, "Missing observation")
        return actual
    require(template == actual, "Changed binding, target or image name")
    if template.endswith(".png"):
        return images.setdefault(template, "")
    return template


def image_budget(template, actual):
    # Include JSON quotes, escaping, all observations and the LF prefix.
    # Base64 characters need no JSON escaping. Each PNG rounds separately.
    images = {}
    empty = fill(template, actual, images)
    available = COMMENT_LIMIT - len(PREFIX) - len(qa.canonical(empty))
    require(available >= 4 * len(images), "No PNG budget left. Keep blocked.")
    return images, available // 4


def load_images(root, images, blocks):
    sizes = {}
    for name in images:
        path = root / name
        require(path.is_file() and not path.is_symlink(), f"Missing or unsafe image: {name}")
        sizes[name] = path.stat().st_size
    used = sum((size + 2) // 3 for size in sizes.values())
    if used > blocks:
        caps = ", ".join(f"{name}={size}/{3 * max(0, blocks - used + (size + 2) // 3)}"
                         for name, size in sizes.items())
        raise ValueError(f"PNG budget exceeded by {4 * (used - blocks)} encoded characters. "
                         f"Bytes/maximum with other PNGs fixed: {caps}. Keep blocked.")
    for name, size in sizes.items():
        with (root / name).open("rb") as stream:
            image = stream.read(size + 1)
        require(len(image) == size, "Image changed during preparation")
        qa.png(image)
        images[name] = base64.b64encode(image).decode("ascii")


def prepare(plan, target, item, path):
    template = worksheet(plan, target, item)
    actual = qa.read_json(path, 65536)
    images, blocks = image_budget(template, actual)
    load_images(path.parent, images, blocks)
    form = fill(template, actual, images)
    require(form["status"] == "pass" and isinstance(form["observed"], str)
            and 12 <= len(form["observed"].strip()) <= 2048, "Missing tester confirmation")
    require(qa.canonical(form["measured"]) == qa.canonical(item["expect"]), "Measurements differ")
    body = qa.canonical(form)
    data = dict(json.loads(body, object_pairs_hook=tuple))
    qa.check_running_build(plan, item, form["binding"], data)
    key = item["key"]
    if key in qa.CHECKPOINTS:
        qa.check_stages(key, data["stages"])
    if "history" in form:
        qa.history_checkpoints(data, key)
    if key in qa.DAYLIGHT:
        qa.daylight_proof(key, data)
    if "views" in form:
        qa.check_views(key, data)
    comment = PREFIX + body.decode("ascii")
    require(len(comment) <= COMMENT_LIMIT, "Comment too large. Keep blocked until readable redacted crops fit.")
    return comment


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plan", type=Path)
    parser.add_argument("sha256", help="Plan digest from the trusted workflow")
    parser.add_argument("run", type=int)
    parser.add_argument("attempt", type=int)
    parser.add_argument("target")
    parser.add_argument("key")
    parser.add_argument("directory", type=Path)
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--budget", action="store_true", help="Report PNG limits for a filled form")
    action.add_argument("--prepare", action="store_true", help="Validate completed form and save a local draft")
    args = parser.parse_args()
    plan = qa.read_json(args.plan)
    qa.check_plan(plan, args.sha256, args.run, args.attempt)
    items = {item["key"]: item for item in plan["cases"]}
    require(args.key in items, "Unknown case")
    item = items[args.key]
    root = args.directory
    path = root / "form.json"
    if args.budget:
        images, blocks = image_budget(worksheet(plan, args.target, item), qa.read_json(path, 65536))
        print(f"{len(images)} PNGs, {4 * blocks} base64 characters in total. "
              f"Safe equal share: {3 * (blocks // len(images))} bytes per PNG.")
    elif args.prepare:
        content = prepare(plan, args.target, item, path)
        with (root / "draft.txt").open("x", encoding="ascii", newline="\n") as out:
            out.write(content)
        print("Local draft only. Inspect all evidence before posting to", plan["head"])
    else:
        form = worksheet(plan, args.target, item)
        root.mkdir()
        path.write_text(json.dumps(form, indent=2), encoding="utf-8")
        (root / "instructions.json").write_bytes(qa.canonical(qa.binding(plan, args.target, item) | {"case": item}))
        print("Unverified worksheet for", plan["head"], form["binding"])


if __name__ == "__main__":
    main()
