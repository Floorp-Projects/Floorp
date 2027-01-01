from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import run_causal_pair as m

class SessionStoreObservationTests(unittest.TestCase):
    def test_observation_preserves_assertions_and_original_command(self):
        root=Path(m.__file__).parent
        original=(root/'restore-hidden-original.js').read_text()
        copy=(root/'restore-hidden-observe-only.js').read_text()
        for line in original.splitlines():
            if any(x in line for x in ('is(isRestoring,','Assert.less(','is(win.gBrowser.visibleTabs.length,','executeSoon(callback);','ss.setWindowState(aWin, JSON.stringify(state), true);')):
                self.assertIn(line.strip(),copy)
        self.assertIn('tracked: ss.getWindowId(win) !== null',copy)
        self.assertNotIn('getWindowState(',copy)
        self.assertIn('throw e;',copy)
        self.assertIn('removeObserver(diagBeforeShow',copy)
        self.assertEqual(m.digest(root/'restore-hidden-original.js'),m.EXPECTED)

    def test_two_isolated_arms_preserve_original(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); support=root/'support'
            for d in ('bin/plugins','certs','modules','mochitest'):
                (support/d).mkdir(parents=True,exist_ok=True)
            (support/'mochitest/runtests.py').touch()
            target=support/'mochitest/browser'/m.CASE
            target.parent.mkdir(parents=True)
            source=(Path(m.__file__).parent/'restore-hidden-original.js').read_bytes()
            target.write_bytes(source)
            binaries=[]
            for name in ('product','daily'):
                binary=root/name/'floorp'; binary.parent.mkdir();binary.touch();(binary.parent/'libxul.so').touch();binaries.append(binary)
            original_digest=m.digest; phases=[]
            def digest(p):
                if p.name=='floorp':return m.EXE
                if p.name=='libxul.so':return m.LIB
                return original_digest(p)
            def run(job,binary_root,timeout,env):
                self.assertEqual(job['id'],'sessionstore-oldformat-003');self.assertEqual(len(job['cases']),16)
                self.assertEqual(target.read_bytes(),source)
                diagnostic_harness=Path(job['argv'][1]);self.assertNotEqual(diagnostic_harness,support/'mochitest/runtests.py')
                text=(diagnostic_harness.parent/'browser'/m.CASE).read_text()
                self.assertIn('RESTORE_WINDOW_DIAG',text)
                self.assertIn('before-setWindowState',text)
                phases.append(binary_root.name)
                return {'outcomes':{m.CASE:'pass'},'exit':0}
            argv=['observe','--support',str(support),'--product',str(binaries[0]),'--daily',str(binaries[1]),'--output',str(root/'out'),'--headless-preliminary']
            with patch.object(sys,'argv',argv),patch.object(m,'digest',side_effect=digest),patch.object(m.runner,'product_processes',return_value=[]),patch.object(m.runner,'run_job',side_effect=run):
                self.assertEqual(m.main(),0)
            self.assertEqual(phases,['product','daily']);self.assertEqual(target.read_bytes(),source)
            self.assertTrue((root/'out/causal-comparison.json').is_file())
            self.assertEqual(list(root.glob('restore-hidden-diagnostic-*')),[])

if __name__=='__main__':unittest.main()
