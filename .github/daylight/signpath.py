# SPDX-License-Identifier: MPL-2.0
"""Inspect, approve and download Daylight SignPath requests over the REST API."""

import json
import os
from pathlib import Path
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile

API = "https://app.signpath.io/Api/v1"
ORGANIZATION = "3b13ba3b-8062-4df7-a4a6-217a5ec352c4"
PROJECT = "Floorp"
POLICY = "release-signing"
REPOSITORY = "https://github.com/Floorp-Projects/Floorp"
GITHUB_REPO = "Floorp-Projects/Floorp"
ARTIFACT_NAMES = {
    "daylight-core-signing": "daylight-windows-core",
    "daylight-stub-signing": "daylight-windows-installer",
}
FAILED = {"Failed", "Denied", "Canceled"}
STATUSES = {"WaitingForArtifactUpload", "InProgress", "WaitingForApproval",
            "Completed", "Failed", "Denied", "Canceled"}

READY_TIMEOUT = 600
SIGN_TIMEOUT = 1800
POLL_INTERVAL = 5
MAX_ARTIFACT_BYTES = 4_000_000_000


class SignPathError(RuntimeError):
    pass


def require(ok, message):
    if not ok:
        raise ValueError(message)


def uuid_value(value):
    try:
        parsed = str(uuid.UUID(value))
    except (ValueError, TypeError, AttributeError):
        raise ValueError("Invalid signing request ID") from None
    require(parsed == value, "Invalid signing request ID")
    return parsed


def _origin(url):
    parts = urllib.parse.urlsplit(url)
    return parts.scheme, parts.hostname, parts.port


class _Redirect(urllib.request.HTTPRedirectHandler):
    """Never forward the API bearer token to another host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is not None and _origin(req.full_url) != _origin(new.full_url):
            new.headers = {k: v for k, v in new.headers.items() if k.lower() != "authorization"}
            new.unredirected_hdrs = {
                k: v for k, v in new.unredirected_hdrs.items() if k.lower() != "authorization"
            }
        return new


_OPENER = urllib.request.build_opener(_Redirect())


def _open(method, url, token, data=None, accept="application/json", timeout=60):
    request = urllib.request.Request(
        url, data=data, method=method,
        headers={"Authorization": "Bearer " + token, "Accept": accept},
    )
    try:
        return _OPENER.open(request, timeout=timeout)
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", "replace")[:500]
        raise SignPathError(
            f"{method} {url} returned HTTP {error.code}: {detail}"
        ) from None


def _url(request_id, suffix=""):
    return f"{API}/{ORGANIZATION}/SigningRequests/{request_id}{suffix}"


def get_request(request_id, token):
    with _open("GET", _url(request_id), token) as response:
        require(response.status == 200, "Unexpected signing request response")
        return json.loads(response.read())


def get_status(request_id, token):
    with _open("GET", _url(request_id, "/Status"), token) as response:
        require(response.status == 200, "Unexpected signing request status response")
        data = json.loads(response.read())
    require(data.get("signingRequestId") == request_id, "Unexpected signing request")
    require(data.get("status") in STATUSES, "Unexpected SignPath status")
    require(isinstance(data.get("isFinalStatus"), bool), "Missing SignPath final status")
    return data


def approve_request(request_id, token):
    with _open("POST", _url(request_id, "/Approve"), token, data=b"") as response:
        require(response.status == 204, "Unexpected SignPath approval response")
        response.read()


def verify_request(info, request_id, config, sha):
    require(isinstance(info, dict), "Invalid signing request")
    require(info.get("signingRequestId") == request_id, "Signing request ID mismatch")
    require(info.get("projectSlug") == PROJECT, "Unexpected SignPath project")
    require(info.get("signingPolicySlug") == POLICY, "Unexpected SignPath policy")
    require(info.get("artifactConfigurationSlug") == config, "Unexpected SignPath configuration")
    origin = info.get("origin")
    require(isinstance(origin, dict), "Missing SignPath origin")
    repository = origin.get("repositoryData")
    require(isinstance(repository, dict), "Missing SignPath origin repository")
    require(repository.get("commitId") == sha, "Unexpected SignPath origin commit")
    require(repository.get("branchName") in ("main", "refs/heads/main"),
            "Unexpected SignPath origin branch")
    url = repository.get("url")
    require(isinstance(url, str) and
            url.rstrip("/").removesuffix(".git").lower() == REPOSITORY.lower(),
            "Unexpected SignPath origin repository")
    return info


def github_run_url():
    server = os.environ.get("GITHUB_SERVER_URL", "https://github.com").rstrip("/")
    repo = os.environ.get("GITHUB_REPOSITORY", GITHUB_REPO)
    run = os.environ.get("GITHUB_RUN_ID", "")
    require(re.fullmatch("[1-9][0-9]*", run), "Invalid GitHub run ID")
    return f"{server}/{repo}/actions/runs/{run}"


def verify_build(info, run_url=None):
    origin = info.get("origin")
    require(isinstance(origin, dict), "Missing SignPath origin")
    build = origin.get("buildData")
    require(isinstance(build, dict), "Missing SignPath build data")
    url = build.get("url")
    expected = (github_run_url() if run_url is None else run_url).rstrip("/")
    require(isinstance(url, str) and
            (url.rstrip("/") == expected or url.startswith(expected + "/")),
            "Unexpected SignPath origin build")
    return info


def get_artifact(artifact_id, token):
    require(re.fullmatch("[1-9][0-9]{0,18}", artifact_id), "Invalid artifact ID")
    repo = os.environ.get("GITHUB_REPOSITORY", GITHUB_REPO)
    url = f"https://api.github.com/repos/{repo}/actions/artifacts/{artifact_id}"
    with _open("GET", url, token, accept="application/vnd.github+json") as response:
        require(response.status == 200, "Unexpected GitHub artifact response")
        return json.loads(response.read())


def verify_artifact(artifact_id, config, sha, token):
    require(config in ARTIFACT_NAMES, "Unexpected SignPath configuration")
    require(token, "Missing GitHub token")
    artifact = get_artifact(artifact_id, token)
    require(str(artifact.get("id")) == artifact_id, "Unexpected GitHub artifact")
    require(artifact.get("name") == ARTIFACT_NAMES[config], "Unexpected GitHub artifact name")
    require(artifact.get("expired") is False, "Expired GitHub artifact")
    run = artifact.get("workflow_run")
    require(isinstance(run, dict), "Missing GitHub artifact run")
    run_id = os.environ.get("GITHUB_RUN_ID", "")
    require(re.fullmatch("[1-9][0-9]*", run_id) and str(run.get("id")) == run_id,
            "Unexpected GitHub artifact run")
    require(run.get("head_sha") == sha, "Unexpected GitHub artifact commit")
    return artifact


def inspect(request_id, config, artifact_id, token, sha, summary_path=None):
    request_id = uuid_value(request_id)
    require(re.fullmatch("[1-9][0-9]{0,18}", artifact_id), "Invalid artifact ID")
    info = get_request(request_id, token)
    verify_request(info, request_id, config, sha)
    verify_build(info)
    require(info.get("status") not in FAILED, "SignPath request already failed")
    require(info.get("unsignedArtifactLink"), "SignPath has not downloaded the unsigned artifact")
    verify_artifact(artifact_id, config, sha, os.environ["GH_TOKEN"])
    origin = info["origin"]
    repository = origin["repositoryData"]
    build = origin.get("buildData")
    run_url = github_run_url()
    text = "\n".join([
        f"### SignPath request `{request_id}`",
        f"- Configuration: `{config}`",
        f"- Status: `{info.get('status')}` (`{info.get('workflowStatus')}`)",
        f"- Signing request: {info.get('webLink')}",
        f"- Origin: `{repository.get('url')}` branch `{repository.get('branchName')}` commit `{repository.get('commitId')}`",
        f"- Build: {build.get('url')} (matches this run)",
        f"- GitHub run: {run_url} artifact `{artifact_id}` (verified)",
    ]) + "\n"
    print(text, end="")
    if summary_path:
        with open(summary_path, "a", encoding="utf-8") as summary:
            summary.write(text)
    return info


def approve(request_id, config, artifact_id, approver_token, ci_token, sha):
    request_id = uuid_value(request_id)
    require(re.fullmatch("[1-9][0-9]{0,18}", artifact_id), "Invalid artifact ID")
    require(approver_token, "Missing SignPath approver token")
    require(ci_token, "Missing SignPath submitter token")
    info = get_request(request_id, ci_token)
    verify_request(info, request_id, config, sha)
    verify_build(info)
    verify_artifact(artifact_id, config, sha, os.environ["GH_TOKEN"])
    if info.get("status") == "Completed" and info.get("isFinalStatus"):
        print("SignPath request already completed")
        return
    if info.get("status") in FAILED:
        raise SignPathError(f"SignPath request already ended as {info.get('status')}")

    deadline = time.monotonic() + READY_TIMEOUT
    while True:
        current = get_status(request_id, ci_token)
        if current["isFinalStatus"]:
            if current["status"] != "Completed":
                raise SignPathError(f"SignPath request ended as {current['status']}")
            print("SignPath request already completed")
            return
        if current["status"] == "WaitingForApproval":
            break
        if time.monotonic() >= deadline:
            raise SignPathError("Timed out waiting for SignPath approval")
        time.sleep(POLL_INTERVAL)

    approve_request(request_id, approver_token)
    print("SignPath request approved")

    deadline = time.monotonic() + SIGN_TIMEOUT
    while True:
        current = get_status(request_id, ci_token)
        if current["isFinalStatus"]:
            if current["status"] != "Completed":
                raise SignPathError(f"SignPath request ended as {current['status']}")
            print("SignPath request completed")
            return
        if time.monotonic() >= deadline:
            raise SignPathError("Timed out waiting for SignPath signing")
        time.sleep(POLL_INTERVAL)


def _extract(archive, target):
    target.mkdir()
    with zipfile.ZipFile(archive) as z:
        seen = set()
        require(sum(f.file_size for f in z.infolist()) < MAX_ARTIFACT_BYTES,
                "Oversize signed artifact")
        for item in z.infolist():
            name = item.filename.rstrip("/")
            require(not set(name.split("/")) & {"", ".", "..", ".git"} and
                    not re.search(r"[\\:\x00-\x1f]", name) and
                    name.casefold() not in seen and
                    (item.external_attr >> 16) & 0o170000 in (0, 0o100000, 0o040000),
                    "Invalid archive entry")
            seen.add(name.casefold())
            path = Path(z.extract(item, target))
            if not item.is_dir() and item.external_attr >> 16 & 0o111:
                path.chmod(0o755)


def download(request_id, target, expected, token):
    request_id = uuid_value(request_id)
    target = Path(target)
    require(not target.exists(), "Target already exists")
    archive = target.parent / (target.name + ".zip")
    require(not archive.exists(), "Archive already exists")
    with _open("GET", _url(request_id, "/SignedArtifact"), token,
               accept="*/*", timeout=300) as response:
        require(response.status == 200, "Unexpected signed artifact response")
        with archive.open("xb") as out:
            total = 0
            while chunk := response.read(1024 * 1024):
                total += len(chunk)
                require(total < MAX_ARTIFACT_BYTES, "Oversize signed artifact")
                out.write(chunk)
    _extract(archive, target)
    archive.unlink()
    for name in expected:
        require((target / name).is_file(), "Missing signed artifact file: " + name)


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    require(argv, "Missing SignPath operation")
    env = os.environ
    if argv[0] == "inspect":
        require(len(argv) == 4, "Expected request, configuration and artifact ID")
        inspect(argv[1], argv[2], argv[3], env["SIGNPATH_API_TOKEN"],
                env["GITHUB_SHA"], env.get("GITHUB_STEP_SUMMARY"))
    elif argv[0] == "approve":
        require(len(argv) == 4, "Expected request, configuration and artifact ID")
        approve(argv[1], argv[2], argv[3], env["SIGNPATH_APPROVER_TOKEN"],
                env["SIGNPATH_API_TOKEN"], env["GITHUB_SHA"])
        summary = env.get("GITHUB_STEP_SUMMARY")
        if summary:
            with open(summary, "a", encoding="utf-8") as out:
                out.write(f"### SignPath request `{uuid_value(argv[1])}` approved via REST API\n")
    elif argv[0] == "download":
        require(len(argv) >= 4, "Expected request, target directory and expected files")
        download(argv[1], argv[2], argv[3:], env["SIGNPATH_API_TOKEN"])
    else:
        raise ValueError("Unknown SignPath operation")


if __name__ == "__main__":
    main()
