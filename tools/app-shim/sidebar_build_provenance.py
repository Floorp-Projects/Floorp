# SPDX-License-Identifier: MPL-2.0
"""Bind fixture results to custom source and the exact sealed native app."""
from pathlib import Path
import hashlib
import json
import os
import plistlib
import subprocess

MANIFEST = 'sidebar-build-provenance.json'
KINDS = frozenset(('pr-chrome-overlay', 'release-overlay'))
EXECUTABLE = 'Contents/MacOS/floorp'

def receipt_path(app):
    """External receipt avoids a resource-seal/executable-signature hash cycle."""
    app = Path(app)
    return app.with_name(app.name+'.'+MANIFEST)

def source_revision(checkout):
    """Name a clean commit or an explicit local-source snapshot, never a fake HEAD."""
    checkout = Path(checkout)
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=checkout, text=True).strip()
    changes = subprocess.check_output(['git', 'diff', 'HEAD', '--binary'], cwd=checkout)
    names = subprocess.check_output(['git', 'ls-files', '--others', '--exclude-standard', '-z'], cwd=checkout).split(b'\0')
    for raw in sorted(name for name in names if name):
        name = os.fsdecode(raw)
        if '__pycache__' in Path(name).parts:
            continue
        path = checkout/name
        if path.is_file():
            changes += raw+b'\0'+path.read_bytes()+b'\0'
    return commit if not changes else commit+'+snapshot:'+hashlib.sha256(changes).hexdigest()

def native_identity(app):
    app = Path(app)
    info = plistlib.loads((app/'Contents/Info.plist').read_bytes())
    return {'executable_path': EXECUTABLE,
            'executable_sha256': hashlib.sha256((app/EXECUTABLE).read_bytes()).hexdigest(),
            'bundle_identifier': info['CFBundleIdentifier'],
            'version': info['CFBundleShortVersionString'],
            'build': info['CFBundleVersion']}

def record_build(app, revision, kind):
    """Builder calls this AFTER signing and verifying the inner app."""
    if kind not in KINDS:
        raise ValueError('unsupported QA candidate kind')
    app = Path(app)
    manifest = {'schema': 2, 'source_revision': revision, 'build_kind': kind,
                'source_scope': 'Floorp custom chrome overlay; native runtime identified separately',
                'native_runtime': native_identity(app),
                'omni_sha256': hashlib.sha256((app/'Contents/Resources/omni.ja').read_bytes()).hexdigest()}
    receipt_path(app).write_text(json.dumps(manifest, indent=2))
    return manifest

def verify_build(app, expected_revision, expected_kind='pr-chrome-overlay'):
    """Unknown, stale, fixture-only or modified candidates cannot pass revision QA."""
    app = Path(app)
    result = {'expected_source_revision': expected_revision, 'app_source_revision': 'unknown',
              'expected_build_kind': expected_kind, 'build_provenance': 'unverified',
              'source_scope': 'custom chrome overlay'}
    try:
        actual = hashlib.sha256((app/'Contents/Resources/omni.ja').read_bytes()).hexdigest()
        result['bundle_sha256'] = actual
        result['native_runtime'] = native_identity(app)
        receipt = receipt_path(app)
        if not receipt.is_file():
            raise ValueError(f'missing build receipt: {receipt}')
        manifest = json.loads(receipt.read_text())
        if not isinstance(manifest, dict):
            raise ValueError('invalid build receipt shape')
        result['app_source_revision'] = manifest.get('source_revision', 'unknown')
        result['build_kind'] = manifest.get('build_kind')
        if manifest.get('schema') != 2:
            raise ValueError('unsupported build receipt')
        if expected_kind not in KINDS or manifest.get('build_kind') != expected_kind:
            raise ValueError('build kind does not match the requested QA candidate')
        if manifest.get('source_revision') != expected_revision:
            raise ValueError('build source does not match the requested revision')
        if manifest.get('omni_sha256') != actual:
            raise ValueError('runtime archive does not match the build receipt')
        if manifest.get('native_runtime') != result['native_runtime']:
            raise ValueError('native executable or identity does not match the build receipt')
        result['build_provenance'] = 'verified'
    except (OSError, ValueError, TypeError, KeyError, plistlib.InvalidFileException) as error:
        result['provenance_reason'] = str(error)
    return result

def require_same_build(app, report, *, completed=False):
    """Compare each launch against the original bytes, even if the receipt changed too."""
    if completed:
        report["functional_status"] = "passed"
    if "expected_case_revision" in report:
        try:
            current_case = source_revision(Path(__file__).resolve().parents[2])
        except (OSError, subprocess.CalledProcessError) as error:
            report["provenance_reason"] = str(error)
            current_case = None
        report["case_revision"] = current_case
        if (not current_case or current_case != report["expected_case_revision"]
                or report.get("build_provenance") != "verified"):
            report.update(status="unverified", build_provenance="unverified")
            raise SystemExit(2)
    current = verify_build(app, report['expected_source_revision'], report['expected_build_kind'])
    fields = ('bundle_sha256', 'native_runtime', 'build_provenance', 'build_kind', 'app_source_revision')
    if any(current.get(key) != report.get(key) for key in fields):
        report.update(build_provenance='unverified', status='unverified',
                      provenance_reason='Candidate or receipt changed during the run')
        raise SystemExit(2)  # Runner finally blocks still write the unverified report.


def functional_success(report):
    report['functional_status'] = 'passed'
    report['status'] = 'passed' if report.get('build_provenance') == 'verified' else 'unverified'

def finish_fixture(report, output, *callbacks):
    """Run all cleanup steps and keep the results if a child times out on exit."""
    failures = []
    for callback in callbacks:
        if callback:
            try:
                callback()
            except Exception as exc:
                failures.append(f"{callback.__name__}: {exc}")
    if failures:
        report["cleanup_errors"] = failures
        if report.get("status") != "unverified":
            report["status"] = "failed"
    output.write_text(json.dumps(report, indent=2))
    print(json.dumps(report))
    if failures and report["status"] != "unverified":
        raise RuntimeError("; ".join(failures))
