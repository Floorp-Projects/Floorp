# SPDX-License-Identifier: MPL-2.0
"""Generate and validate approved Daylight update offers without publishing them."""
from datetime import datetime, timezone
import hashlib
from pathlib import Path
import re
import xml.etree.ElementTree as ET

SCHEMA = "floorp-daylight-update-feed-v1"
TARGETS = {
    "linux": ("floorp-daylight-linux-full.mar", ("browser/daylight/Linux/x86_64/update.xml",)),
    "windows": ("floorp-daylight-windows-full.mar", ("browser/daylight/WINNT/x86_64/update.xml",)),
    "mac": ("floorp-daylight-mac-full.mar", (
        "browser/daylight/Darwin/x86_64/update.xml",
        "browser/daylight/Darwin/aarch64/update.xml",
    )),
}
ENDPOINTS = tuple(path for _, paths in TARGETS.values() for path in paths)
UNSUPPORTED = "browser/daylight/Linux/aarch64/update.xml"
MACHINE = re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-daylight\.([1-9][0-9]{0,4})")
UUIDV7 = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
GECKO = re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:\.(0|[1-9][0-9]*))?(?:b[1-9][0-9]*)?")
DISPLAY = re.compile(r"Floorp Daylight Snapshot ([0-9]{4})-([0-9]{2})-([0-9]{2})(?: \(revision [1-9][0-9]*\))?")
UPDATE_ATTRIBUTES = {
    "type", "displayVersion", "appVersion", "platformVersion", "buildID",
    "appVersion2", "buildID2", "detailsURL",
}
PATCH_ATTRIBUTES = {"type", "URL", "size", "hashFunction", "hashValue"}
XML_DECLARATION = re.compile(r"\A<\?xml\s+[^?]*\?>")
XML_ENCODING = re.compile("\\sencoding\\s*=\\s*(['\"])([^'\"]*)\\1", re.IGNORECASE)


def require(value, message):
    if not value:
        raise ValueError(message)


def machine_parts(value):
    match = MACHINE.fullmatch(value)
    require(match and int(match[4]) <= 65535, "Invalid Daylight machine version")
    return tuple(map(int, match.groups()))


def valid_build_id(value):
    require(type(value) is str and re.fullmatch(r"[0-9]{14}", value), "buildID must be a UTC timestamp")
    try:
        parsed = datetime.strptime(value, "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc)
    except ValueError as error:
        raise ValueError("buildID must be a valid UTC timestamp") from error
    require(parsed.strftime("%Y%m%d%H%M%S") == value, "buildID must be a valid UTC timestamp")
    return value


def xml_attribute(value):
    text = str(value)
    for character in text:
        code = ord(character)
        require(not (
            code < 32 and character not in "\t\n\r" or
            0xD800 <= code <= 0xDFFF or code in (0xFFFE, 0xFFFF)
        ), "Update XML attribute contains an invalid XML character")
    return (text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            .replace('"', "&quot;").replace("'", "&apos;")
            .replace("\t", "&#9;").replace("\n", "&#10;").replace("\r", "&#13;"))


def validate_display(value):
    require(type(value) is str, "displayVersion must be a string")
    match = DISPLAY.fullmatch(value)
    require(match, "displayVersion must be the Daylight snapshot date")
    year, month, day = map(int, match.groups())
    datetime(year, month, day, tzinfo=timezone.utc)
    return value


def source(metadata, target):
    require(type(metadata) is dict and metadata.get("channel") == "daylight",
            "Candidate metadata must be daylight")
    sources = metadata.get("sources")
    require(type(sources) is dict and type(sources.get(target)) is dict,
            f"Missing {target} candidate metadata")
    row = sources[target]
    for key in ("machineVersion", "buildID", "geckoVersion", "displayVersion", "buildID2"):
        require(type(row.get(key)) is str and row[key], f"{target}.{key} is required")
    machine_parts(row["machineVersion"])
    valid_build_id(row["buildID"])
    require(GECKO.fullmatch(row["geckoVersion"]), "geckoVersion has an invalid format")
    validate_display(row["displayVersion"])
    require(UUIDV7.fullmatch(row["buildID2"]), f"{target}.buildID2 must be UUIDv7")
    return row


def update_xml(row, tag, mar_url, size, sha512):
    gecko = xml_attribute(row["geckoVersion"])
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<updates>\n'
        f'  <update type="minor" displayVersion="{xml_attribute(row["displayVersion"])}" '
        f'appVersion="{gecko}" platformVersion="{gecko}" '
        f'buildID="{xml_attribute(row["buildID"])}" '
        f'appVersion2="{xml_attribute(row["machineVersion"])}" '
        f'buildID2="{xml_attribute(row["buildID2"])}" '
        f'detailsURL="https://github.com/Floorp-Projects/Floorp/releases/tag/{xml_attribute(tag)}">\n'
        f'    <patch type="complete" URL="{xml_attribute(mar_url)}" size="{size}" '
        f'hashFunction="sha512" hashValue="{sha512}"/>\n'
        '  </update>\n'
        '</updates>\n'
    )


def build(metadata, tag, root):
    require(type(tag) is str and tag.startswith("v") and machine_parts(tag[1:]),
            "Unexpected Daylight tag")
    rows = {target: source(metadata, target) for target in TARGETS}
    versions = {row["machineVersion"] for row in rows.values()}
    require(len(versions) == 1 and "v" + next(iter(versions)) == tag,
            "All platforms must use the same Daylight version as the tag")
    require(len({row["geckoVersion"] for row in rows.values()}) == 1,
            "All platforms must use the same Gecko version")
    endpoints = {}
    for target, (asset, paths) in TARGETS.items():
        path = Path(root) / asset
        require(path.is_file(), f"Missing signed {asset}")
        data = path.read_bytes()
        require(0 < len(data) < 3_000_000_000, f"Invalid signed {asset}")
        row = rows[target]
        sha512 = hashlib.sha512(data).hexdigest()
        url = f"https://github.com/Floorp-Projects/Floorp/releases/download/{tag}/{asset}"
        xml = update_xml(row, tag, url, len(data), sha512)
        encoded = xml.encode()
        for endpoint in paths:
            endpoints[endpoint] = {
                "target": target,
                "asset": asset,
                "version": row["machineVersion"],
                "xml": xml,
                "sha256": "sha256:" + hashlib.sha256(encoded).hexdigest(),
            }
    return {
        "schema": SCHEMA,
        "channel": "daylight",
        "tag": tag,
        "endpoints": endpoints,
    }


def strict_xml_text(raw):
    if type(raw) is not bytes or len(raw) >= 1_000_000 or b"\x00" in raw:
        raise ET.ParseError("update feed is not strict UTF-8 XML")
    try:
        text = raw.decode("utf-8", "strict")
    except UnicodeDecodeError as error:
        raise ET.ParseError("update feed is not strict UTF-8 XML") from error
    if text.startswith("\ufeff"):
        text = text[1:]
    lowered = text.lower()
    if "<!doctype" in lowered or "<!entity" in lowered:
        raise ET.ParseError("DTD and entity declarations are not allowed")
    declaration = XML_DECLARATION.match(text)
    if declaration:
        encoding = XML_ENCODING.search(declaration.group(0))
        if encoding and encoding[2].lower() != "utf-8":
            raise ET.ParseError("update feed encoding declaration conflicts with UTF-8")
    return text


def xml_root(raw):
    return ET.fromstring(strict_xml_text(raw))


def parse_offer(raw):
    require(type(raw) is bytes and len(raw) < 1_000_000, "foreign or malformed update feed")
    try:
        root = xml_root(raw)
    except (ET.ParseError, ValueError) as error:
        raise ValueError("foreign or malformed update feed") from error
    require(root.tag == "updates", "foreign or malformed update feed")
    if len(root) == 0:
        require(not root.text or not root.text.strip(), "foreign or malformed update feed")
        return None
    require(len(root) == 1 and root[0].tag == "update" and len(root[0]) == 1 and
            root[0][0].tag == "patch", "foreign or malformed update feed")
    update, patch = root[0], root[0][0]
    require(set(update.attrib) == UPDATE_ATTRIBUTES and set(patch.attrib) == PATCH_ATTRIBUTES,
            "foreign or malformed update feed")
    return {
        **update.attrib,
        "patchType": patch.attrib["type"],
        "patchURL": patch.attrib["URL"],
        "patchSize": patch.attrib["size"],
        "patchHashFunction": patch.attrib["hashFunction"],
        "patchHash": patch.attrib["hashValue"],
    }


def offer_shape(offer, version, asset):
    release_url = "https://github.com/Floorp-Projects/Floorp/releases"
    try:
        machine_parts(version)
        validate_display(offer["displayVersion"])
        valid_build_id(offer["buildID"])
        return (
            offer["type"] == "minor" and
            bool(GECKO.fullmatch(offer["appVersion"])) and
            offer["appVersion"] == offer["platformVersion"] and
            bool(UUIDV7.fullmatch(offer["buildID2"])) and
            offer["appVersion2"] == version and
            offer["detailsURL"] == release_url + "/tag/v" + version and
            offer["patchType"] == "complete" and
            offer["patchURL"] == release_url + "/download/v" + version + "/" + asset and
            offer["patchHashFunction"] == "sha512" and
            bool(re.fullmatch(r"[1-9][0-9]*", offer["patchSize"])) and
            bool(re.fullmatch(r"[0-9a-f]{128}", offer["patchHash"]))
        )
    except (KeyError, TypeError, ValueError):
        return False


def validate(feed):
    require(type(feed) is dict and set(feed) == {"schema", "channel", "tag", "endpoints"} and
            feed["schema"] == SCHEMA and feed["channel"] == "daylight",
            "Invalid Daylight update feed record")
    require(type(feed["tag"]) is str and feed["tag"].startswith("v") and
            bool(machine_parts(feed["tag"][1:])), "Invalid Daylight update feed tag")
    require(type(feed["endpoints"]) is dict and set(feed["endpoints"]) == set(ENDPOINTS),
            "Daylight feed must cover exactly the verified endpoint set")
    version = feed["tag"][1:]
    offers = {}
    for path, entry in feed["endpoints"].items():
        require(type(entry) is dict and set(entry) == {"target", "asset", "version", "xml", "sha256"},
                f"Invalid endpoint record for {path}")
        owner = next((target for target, (_, paths) in TARGETS.items() if path in paths), None)
        require(owner == entry["target"] and TARGETS[owner][0] == entry["asset"] and
                entry["version"] == version and type(entry["xml"]) is str,
                f"Endpoint ownership mismatch for {path}")
        raw = entry["xml"].encode()
        require("sha256:" + hashlib.sha256(raw).hexdigest() == entry["sha256"],
                f"Endpoint hash mismatch for {path}")
        offer = parse_offer(raw)
        try:
            valid = offer_shape(offer, version, entry["asset"])
            row = dict(
                machineVersion=offer["appVersion2"], buildID=offer["buildID"],
                geckoVersion=offer["appVersion"], displayVersion=offer["displayVersion"],
                buildID2=offer["buildID2"],
            )
            canonical = update_xml(row, feed["tag"], offer["patchURL"],
                                   int(offer["patchSize"]), offer["patchHash"])
            valid = valid and entry["xml"] == canonical
        except (TypeError, ValueError):
            valid = False
        require(bool(offer and valid), f"Endpoint XML mismatch for {path}")
        offers[path] = offer
    require(len({offer["appVersion"] for offer in offers.values()}) == 1,
            "Inconsistent per-platform Gecko version")
    mac_paths = TARGETS["mac"][1]
    require(len({feed["endpoints"][path]["xml"] for path in mac_paths}) == 1,
            "Mismatched macOS universal endpoint data")
    return feed
