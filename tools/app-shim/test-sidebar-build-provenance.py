# SPDX-License-Identifier: MPL-2.0
import tempfile
import unittest
from pathlib import Path
from sidebar_build_provenance import record_build, verify_build, functional_success

class ProvenanceTests(unittest.TestCase):
    def test_missing_receipt_cannot_pass_revision_qa(self):
        with tempfile.TemporaryDirectory() as folder:
            result = verify_build(Path(folder), 'reviewed')
            functional_success(result)
            self.assertEqual(result['status'], 'unverified')
            self.assertEqual(result['functional_status'], 'passed')

    def test_exact_build_and_revision_pass_but_stale_or_modified_builds_do_not(self):
        with tempfile.TemporaryDirectory() as folder:
            app = Path(folder)
            resources = app/'Contents/Resources'
            resources.mkdir(parents=True)
            archive = resources/'omni.ja'
            archive.write_bytes(b'fixture custom chrome')
            record_build(app, 'reviewed', 'test-fixture')
            valid = verify_build(app, 'reviewed')
            functional_success(valid)
            self.assertEqual(valid['status'], 'passed')
            stale = verify_build(app, 'newer')
            functional_success(stale)
            self.assertEqual(stale['status'], 'unverified')
            archive.write_bytes(b'modified chrome')
            modified = verify_build(app, 'reviewed')
            functional_success(modified)
            self.assertEqual(modified['status'], 'unverified')

if __name__ == '__main__':
    unittest.main()
