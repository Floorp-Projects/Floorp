# SPDX-License-Identifier: MPL-2.0
"""Bind functional fixture results to the custom source used for an app build."""
from pathlib import Path
import hashlib
import json
import subprocess

MANIFEST = 'sidebar-build-provenance.json'

def source_revision(checkout):
    """Name a clean commit or an explicit local-source snapshot, never a fake HEAD."""
    checkout = Path(checkout)
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=checkout, text=True).strip()
    changes = subprocess.check_output(['git', 'diff', 'HEAD', '--binary'], cwd=checkout)
    names = subprocess.check_output(['git', 'ls-files', '--others', '--exclude-standard'], cwd=checkout, text=True).splitlines()
    for name in sorted(names):
        if '__pycache__' in Path(name).parts:
            continue
        path = checkout/name
        if path.is_file():
            changes += name.encode()+b'\0'+path.read_bytes()+b'\0'
    return commit if not changes else commit+'+snapshot:'+hashlib.sha256(changes).hexdigest()

def record_build(app, revision, kind):
    """Called by a builder after checking the source stayed stable during build."""
    resources = Path(app)/'Contents/Resources'
    manifest = {'schema': 1, 'source_revision': revision, 'build_kind': kind,
                'source_scope': 'Floorp custom chrome overlay; native runtime identified separately',
                'omni_sha256': hashlib.sha256((resources/'omni.ja').read_bytes()).hexdigest()}
    (resources/MANIFEST).write_text(json.dumps(manifest, indent=2))
    return manifest

def verify_build(app, expected_revision):
    """Unknown, stale, or modified builds cannot pass current-revision QA."""
    resources = Path(app)/'Contents/Resources'
    result = {'expected_source_revision': expected_revision, 'app_source_revision': 'unknown',
              'build_provenance': 'unverified', 'source_scope': 'custom chrome overlay'}
    try:
        manifest = json.loads((resources/MANIFEST).read_text())
        if not isinstance(manifest, dict):
            raise ValueError('invalid build receipt shape')
        result['app_source_revision'] = manifest.get('source_revision', 'unknown')
        actual = hashlib.sha256((resources/'omni.ja').read_bytes()).hexdigest()
        result['bundle_sha256'] = actual
        if manifest.get('schema') != 1:
            raise ValueError('unsupported build receipt')
        if manifest.get('source_revision') != expected_revision:
            raise ValueError('build source does not match the requested revision')
        if manifest.get('omni_sha256') != actual:
            raise ValueError('runtime archive does not match the build receipt')
        result.update(build_provenance='verified', build_kind=manifest.get('build_kind'))
    except (OSError, ValueError, TypeError) as error:
        result['provenance_reason'] = str(error)
    return result

def functional_success(report):
    report['functional_status'] = 'passed'
    report['status'] = 'passed' if report.get('build_provenance') == 'verified' else 'unverified'
