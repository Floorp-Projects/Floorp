# SPDX-License-Identifier: MPL-2.0
import json
import plistlib
import subprocess
import tempfile
import unittest
import sys
from unittest.mock import Mock, patch
from sidebar_build_provenance import finish_fixture
from pathlib import Path
from sidebar_build_provenance import require_same_build, record_build, verify_build, functional_success, receipt_path, source_revision

class ProvenanceTests(unittest.TestCase):
    def fixture(self, folder):
        app=Path(folder)/'Candidate.app'
        (app/'Contents/Resources').mkdir(parents=True)
        (app/'Contents/MacOS').mkdir()
        (app/'Contents/Resources/omni.ja').write_bytes(b'fixture chrome')
        (app/'Contents/MacOS/floorp').write_bytes(b'fixture native executable')
        (app/'Contents/Info.plist').write_bytes(plistlib.dumps({'CFBundleIdentifier':'org.floorp.fixture','CFBundleShortVersionString':'12.21.6','CFBundleVersion':'fixture'}))
        return app

    def status(self, app, revision='reviewed', kind='pr-chrome-overlay'):
        result=verify_build(app,revision,kind)
        functional_success(result)
        return result['status']

    def test_missing_receipt_cannot_pass_revision_qa(self):
        with tempfile.TemporaryDirectory() as folder:
            app=self.fixture(folder)
            result=verify_build(app,'reviewed')
            functional_success(result)
            self.assertEqual(result['status'],'unverified')
            self.assertEqual(result['functional_status'],'passed')
            self.assertEqual(result['build_provenance'],'unverified')
            self.assertIn('missing build receipt',result['provenance_reason'].lower())

    def test_missing_app_is_rejected_separately(self):
        with tempfile.TemporaryDirectory() as folder:
            result=verify_build(Path(folder)/'Missing.app','reviewed')
            functional_success(result)
            self.assertEqual(result['status'],'unverified')
            self.assertEqual(result['functional_status'],'passed')
            self.assertNotIn('bundle_sha256',result)
            self.assertIn('missing.app',result['provenance_reason'].lower())

    def test_source_archive_native_and_candidate_kind_are_all_required(self):
        with tempfile.TemporaryDirectory() as folder:
            app=self.fixture(folder)
            record_build(app,'reviewed','pr-chrome-overlay')
            self.assertEqual(self.status(app),'passed')
            self.assertEqual(self.status(app,'newer'),'unverified')
            self.assertEqual(self.status(app,kind='release-overlay'),'unverified')
            (app/'Contents/Resources/omni.ja').write_bytes(b'changed chrome')
            self.assertEqual(self.status(app),'unverified')
            record_build(app,'reviewed','pr-chrome-overlay')
            (app/'Contents/MacOS/floorp').write_bytes(b'changed native executable')
            self.assertEqual(self.status(app),'unverified')
            record_build(app,'reviewed','release-overlay')
            self.assertEqual(self.status(app,kind='release-overlay'),'passed')
            manifest=json.loads(receipt_path(app).read_text())
            manifest['build_kind']='test-fixture'
            receipt_path(app).write_text(json.dumps(manifest))
            self.assertEqual(self.status(app,kind='test-fixture'),'unverified')
            with self.assertRaises(ValueError):record_build(app,'reviewed','test-fixture')

    def test_native_metadata_schema_and_malformed_receipts_reject_with_reasons(self):
        with tempfile.TemporaryDirectory() as folder:
            app=self.fixture(folder)
            info=app/'Contents/Info.plist';original=info.read_bytes()
            def rejection():
                result=verify_build(app,'reviewed')
                self.assertEqual(result['build_provenance'],'unverified')
                self.assertTrue(result['provenance_reason'])
                functional_success(result)
                self.assertEqual(result['functional_status'],'passed')
                self.assertEqual(result['status'],'unverified')
            for key in ['CFBundleIdentifier','CFBundleShortVersionString','CFBundleVersion']:
                record_build(app,'reviewed','pr-chrome-overlay')
                changed=plistlib.loads(original);changed[key]+='-changed'
                info.write_bytes(plistlib.dumps(changed));rejection()
                info.write_bytes(original)
                self.assertEqual(self.status(app),'passed')
            for malformed in ['schema','json','shape']:
                record_build(app,'reviewed','pr-chrome-overlay')
                receipt=receipt_path(app);valid=receipt.read_bytes()
                altered=json.loads(valid);altered['schema']=99
                bad=json.dumps(altered) if malformed=='schema' else ('{malformed' if malformed=='json' else json.dumps([]))
                receipt.write_text(bad)
                rejection();receipt.write_bytes(valid)
                self.assertEqual(self.status(app),'passed')

    def test_replacement_between_launches_invalidates_run(self):
        for target in ('Contents/MacOS/floorp', 'Contents/Resources/omni.ja'):
            with self.subTest(target=target), tempfile.TemporaryDirectory() as folder:
                app = self.fixture(folder)
                record_build(app, 'reviewed', 'pr-chrome-overlay')
                report = verify_build(app, 'reviewed')
                require_same_build(app, report)
                (app/target).write_bytes(b'rebuilt')
                record_build(app, 'reviewed', 'pr-chrome-overlay')
                for completed in (False, True):
                    attempt = dict(report, functional_status="not_run")
                    with self.assertRaises(SystemExit) as exit_info:
                        require_same_build(app, attempt, completed=completed)
                    self.assertEqual(exit_info.exception.code, 2)
                    self.assertEqual(attempt['status'], 'unverified')
                    self.assertEqual(attempt['build_provenance'], 'unverified')
                    self.assertEqual(attempt['functional_status'], 'passed' if completed else 'not_run')

    def test_missing_approval_cannot_launch_packaged_cases(self):
        for case,extra in [('suite',[]),('hub-restart',[]),('payment-popup',[]),
                           ('live-badge',[]),('live-badge',['--restore-scale'])]:
            with self.subTest(case=case,options=extra),tempfile.TemporaryDirectory() as folder:
                app=self.fixture(folder)
                root=Path(__file__).resolve().parent
                record_build(app, source_revision(root.parents[1]), 'pr-chrome-overlay')
                result=subprocess.run([sys.executable,'-B',str(root/f'test-sidebar-{case}.py'),str(app),*extra],
                    capture_output=True,text=True,timeout=20)
                self.assertEqual(result.returncode,2,result.stderr)

    def test_runner_rejects_missing_build_and_changed_checkout_before_launch(self):
        with tempfile.TemporaryDirectory() as folder:
            app = self.fixture(folder)
            report = verify_build(app, "approved")
            report["expected_case_revision"] = "approved"
            with patch("sidebar_build_provenance.source_revision", return_value="approved"):
                with self.assertRaises(SystemExit) as error:
                    require_same_build(app, report)
                self.assertEqual(error.exception.code, 2)
            record_build(app, "approved", "pr-chrome-overlay")
            result = verify_build(app, "approved")
            result["expected_case_revision"] = "approved"
            with patch("sidebar_build_provenance.source_revision", return_value="stale"):
                with self.assertRaises(SystemExit) as error:
                    require_same_build(app, result)
                self.assertEqual(error.exception.code, 2)
                self.assertEqual(result["case_revision"], "stale")
                self.assertEqual(result["status"], "unverified")

    def test_close_failure_preserves_evidence_and_continues_cleanup(self):
        with tempfile.TemporaryDirectory() as folder:
            def timeout():
                raise subprocess.TimeoutExpired("test browser", 1)
            output = Path(folder)/"report.json"
            for status in ("passed", "unverified"):
                close_proxy = Mock()
                with self.assertRaises(RuntimeError) if status=="passed" else self.subTest(status=status):
                    finish_fixture({"status":status},output,timeout,close_proxy)
                close_proxy.assert_called_once()
                result = json.loads(output.read_text())
                self.assertEqual(result["status"], "failed" if status=="passed" else status)
                self.assertTrue(result["cleanup_errors"])

    def test_tracked_snapshot_states(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            def git(*args):
                return subprocess.check_output(['git', '-c', 'user.name=Fixture', '-c',
                    'user.email=fixture@example.invalid', *args], cwd=root, text=True).strip()
            git('init', '-q')
            path = root/'source.ts'
            path.write_text('original')
            git('add', path.name)
            git('commit', '-qm', 'fixture')
            head = git('rev-parse', 'HEAD')
            self.assertEqual(source_revision(root), head)
            path.write_text('edited')
            edited = source_revision(root)
            path.write_text('second edit')
            changed = source_revision(root)
            self.assertNotEqual(edited, changed)
            for state in ('unstaged', 'staged', 'deleted'):
                if state == 'staged':
                    git('add', path.name)
                elif state == 'deleted':
                    path.unlink()
                snapshot = source_revision(root)
                self.assertTrue(snapshot.startswith(head + '+snapshot:'), state)
                self.assertEqual(snapshot, source_revision(root), state)
                if state == 'deleted':
                    self.assertNotEqual(snapshot, changed)
                else:
                    self.assertEqual(snapshot, changed, state)
            git('restore', '--source=HEAD', '--staged', '--worktree', path.name)
            self.assertEqual(source_revision(root), head)

    def test_untracked_unicode_and_newline_names_change_source_snapshot(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            subprocess.run(['git','init','-q',str(root)],check=True)
            subprocess.run(['git','-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','fixture'],cwd=root,check=True)
            previous=source_revision(root)
            for name in ['日本語.ts','line\nbreak.ts']:
                path=root/name
                path.write_text('first')
                added=source_revision(root)
                self.assertNotEqual(previous,added)
                path.write_text('second')
                self.assertNotEqual(added,source_revision(root))
                previous=source_revision(root)

if __name__ == '__main__':unittest.main()
