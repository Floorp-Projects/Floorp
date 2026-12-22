# SPDX-License-Identifier: MPL-2.0
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

import preflight_evidence as replay


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.root = self.folder / 'new'

    def artifact(self, filename='plan.json'):
        path = self.folder / '3.zip'
        with zipfile.ZipFile(path, 'w') as z:
            z.writestr(filename, '{"session":"DO_NOT_ECHO"}')
        return dict(id=3, name='qa-plan-5-1', digest='sha256:' + hashlib.sha256(path.read_bytes()).hexdigest())

    def inspect(self, *artifacts):
        report = replay.inspect_archive_set(list(artifacts), self.folder, self.root)
        self.assertFalse(report['passed'])
        self.assertNotIn('DO_NOT_ECHO', json.dumps(report))
        return report['stages']

    def test_only_verified_bytes_are_staged(self):
        art = self.artifact()
        art['digest'] = 'sha256:' + '0' * 64
        self.assertFalse(self.inspect(art)['archive']['passed'])
        self.assertFalse((self.root / 'plan/plan.json').exists())

    def test_only_reachable_device_exclusions_on_isolated_changes(self):
        from unittest.mock import patch
        scope = replay.daylight_scope
        with patch.object(scope, "isolated_from_daylight", return_value=True):
            for area in ("branding", "shared_updater"):
                replay._device_scope([], sorted(scope.ALL - scope.IMPACT[area]))
            replay._device_scope([], sorted(scope.ALL))
            with self.assertRaisesRegex(ValueError, "Invalid Daylight scope"):
                replay._device_scope([], ["daylight.scheduled-delivery"])
        with patch.object(scope, "isolated_from_daylight", return_value=False):
            with self.assertRaisesRegex(ValueError, "Invalid Daylight scope"):
                replay._device_scope([], sorted(scope.ALL - scope.UPDATES))

    def test_duplicate_artifact(self):
        art = self.artifact()
        self.assertFalse(self.inspect(art, art)['archive']['passed'])

    def test_traversal(self):
        self.assertFalse(self.inspect(self.artifact('../../outside.json'))['archive']['passed'])
        self.assertFalse((self.folder / 'outside.json').exists())

    def test_no_reuse(self):
        self.root.mkdir()
        self.assertFalse(self.inspect(self.artifact())['archive']['passed'])
        self.assertEqual(list(self.root.iterdir()), [])

    def test_no_model_text_in_diagnostics(self):
        self.assertFalse(self.inspect(self.artifact())['plan']['passed'])

    def test_reserved_windows_name(self):
        self.assertFalse(self.inspect(self.artifact('COM1.json'))['archive']['passed'])

    def test_changed_feedback_origin(self):
        initial = {'run': 12}
        plan = dict(initial, feedback={'initial': 'stale'})
        with self.assertRaisesRegex(ValueError, 'Probe changed'):
            replay._feedback(initial, plan, {}, self.root)

    def test_both_failed_and_blocked_remain_visible(self):
        target = 'linux-x64'
        items = [dict(key=k, expect={}, targets=[target]) for k in ('a', 'b', 'missing')]
        plan = dict(run=1, attempt=1, candidates={target: {}}, cases=items)
        rows = [dict(replay.contract.binding(plan, target, item), status=status)
                for item, status in zip(items, ('fail', 'blocked'))]
        path = self.folder / 'results.json'
        path.write_text(json.dumps(rows), encoding='utf-8')
        stage = {}
        with self.assertRaisesRegex(ValueError, 'Incomplete results'):
            replay._inspect_target(plan, target, self.folder, stage)
        self.assertEqual(stage['failures'], ['a'])
        self.assertEqual(stage['blocked'], ['b'])
        self.assertEqual(stage['missing'], ['missing'])
        rows[0]['candidate'] = {'run': 2}
        path.write_text(json.dumps(rows), encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'Wrong binding'):
            replay._inspect_target(plan, target, self.folder, {})
