from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import run_causal_pair as m

class CausalPairTests(unittest.TestCase):
    def test_controlled_variants_differ_only_in_order(self):
        root=Path(m.__file__).parent
        after=(root/'splitter-focus-after-navigation.js').read_text()
        before=(root/'splitter-focus-before-navigation.js').read_text()
        original=(root/'splitter-original.js').read_text()
        self.assertEqual(after.replace('const focusAfterNavigation = true;', 'const focusAfterNavigation = false;',1),before)
        marker='  await expectFocusAfterKey(splitter, "KEY_Tab");'
        self.assertEqual(after[after.index(marker):],original[original.index(marker):])
        self.assertIn('response.processAsync();',after)
        self.assertIn('pendingResponse.finish();',after)
        self.assertIn('server.stop(resolve)',after)

    def test_four_independent_arms_preserve_packaged_original(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp); support=root/'support'
            for d in ('bin/plugins','certs','modules','mochitest'):
                (support/d).mkdir(parents=True,exist_ok=True)
            (support/'mochitest/runtests.py').touch()
            target=support/'mochitest/browser'/m.CASE
            target.parent.mkdir(parents=True)
            source=(Path(m.__file__).parent/'splitter-original.js').read_bytes()
            target.write_bytes(source)
            binaries=[]
            for name in ('product','daily'):
                binary=root/name/'floorp'; binary.parent.mkdir();binary.touch();(binary.parent/'libxul.so').touch();binaries.append(binary)
            original_digest=m.digest; variants=[]
            def digest(p):
                if p.name=='floorp':return m.EXE
                if p.name=='libxul.so':return m.LIB
                return original_digest(p)
            def run(job, binary_root, timeout, env):
                self.assertEqual(job['id'],'tabs-007');self.assertEqual(len(job['cases']),16)
                self.assertEqual(target.read_bytes(),source)
                diagnostic_harness=Path(job['argv'][1]);self.assertNotEqual(diagnostic_harness,support/'mochitest/runtests.py')
                text=(diagnostic_harness.parent/'browser'/m.CASE).read_text()
                self.assertIn('FOCUS_CONTROLLED before', text.replace('${phase}', 'before'))
                self.assertIn('Diagnostic control: requested load state',text)
                variants.append(('after' if 'const focusAfterNavigation = true;' in text else 'before',binary_root.name))
                return {'outcomes':{m.CASE:'pass'},'exit':0}
            argv=['causal','--support',str(support),'--product',str(binaries[0]),'--daily',str(binaries[1]),'--output',str(root/'out'),'--headless-preliminary']
            with patch.object(sys,'argv',argv), patch.object(m,'digest',side_effect=digest),patch.object(m.runner,'product_processes',return_value=[]),patch.object(m.runner,'run_job',side_effect=run):
                self.assertEqual(m.main(),0)
            self.assertEqual(variants,[('after','product'),('before','product'),('after','daily'),('before','daily')])
            self.assertEqual(target.read_bytes(),source)
            self.assertTrue((root/'out/causal-comparison.json').is_file())
            self.assertEqual(list(root.glob('splitter-diagnostic-support-*')),[])

if __name__=='__main__':unittest.main()
