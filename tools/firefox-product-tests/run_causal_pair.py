"""Independent SessionStore lifecycle observation; never a substitute for the 289-case gate."""
from __future__ import annotations
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import product_cohort as cohort
import run_product_cohort as runner

CASE='browser/components/sessionstore/test/browser_595601-restore_hidden.js'
EXPECTED='ca02dbdd7e62b9979a94fb49652ec49021ef725880d54aaaa13309954b52baa2'
EXE='fc1192a3bb23ed5244fc303a924134dfb00ab96c3397a767a0d3adafe8887822'
LIB='7f3de125e5c165d934fdcd51591574036956e1e5822442bb8ed187a73858d08c'

def digest(path): return hashlib.sha256(path.read_bytes()).hexdigest()

def main():
    ap=argparse.ArgumentParser(description=__doc__)
    for k in ('support','product','daily','output'):
        ap.add_argument('--'+k,required=True,type=Path)
    ap.add_argument('--headless-preliminary',action='store_true')
    ap.add_argument('--timeout',type=int,default=900)
    a=ap.parse_args()
    support=a.support.resolve(strict=True); product=a.product.resolve(strict=True); daily=a.daily.resolve(strict=True)
    for binary in (product,daily):
        if digest(binary)!=EXE or digest(binary.parent/'libxul.so')!=LIB:
            raise SystemExit('unexpected product or libxul identity')
    if not a.headless_preliminary and not os.environ.get('DISPLAY'):
        raise SystemExit('no display: cannot run as visible comparison')
    candidates=[p for p in support.rglob(Path(CASE).name) if p.is_file() and str(p).replace(os.sep,'/').endswith(CASE)]
    if len(candidates)!=1 or digest(candidates[0])!=EXPECTED:
        raise SystemExit('exact packaged original not uniquely identified')
    orig=candidates[0]; a.output.mkdir(parents=True,exist_ok=False)
    variant_path=Path(__file__).parent/'restore-hidden-observe-only.js'
    original_bytes=orig.read_bytes()
    plan=json.loads(cohort.PLAN.read_text(encoding='utf-8'))
    group=next(c for c in plan['cohorts'] if c['id']=='sessionstore-oldformat')
    report={'kind':'diagnostic-only','experiment':'sessionstore-window-lifecycle-observation','primary-verdict':'independent-only-never-altered','headless-preliminary':a.headless_preliminary,'original-sha256':EXPECTED,'runs':{}}
    with tempfile.TemporaryDirectory(prefix='restore-hidden-diagnostic-',dir=support.parent) as scratch:
        copied_support=Path(scratch)/'support'
        shutil.copytree(support,copied_support,symlinks=True)
        modified=copied_support/orig.relative_to(support)
        if not modified.resolve().is_relative_to(copied_support.resolve()) or modified.is_symlink():
            raise SystemExit('diagnostic target outside isolated copy')
        try:
            for label,binary in [('product',product),('daily',daily)]:
                if runner.product_processes(binary.parent):
                    raise SystemExit('existing product processes: do not interfere')
                modified.write_bytes(variant_path.read_bytes())
                output=a.output/f'{label}-observe-only'; output.mkdir()
                jobs=cohort.commands([group],copied_support,Path(sys.executable),binary,output,16)
                job,=[j for j in jobs if CASE in j['cases']]
                if job['id']!='sessionstore-oldformat-003' or len(job['cases'])!=16:
                    raise SystemExit('wrong diagnostic batch')
                opts=['--setenv','MOZ_HEADLESS=1'] if a.headless_preliminary else []
                result=runner.run_job({**job,'argv':[*job['argv'],*opts]},binary.parent,a.timeout,dict(os.environ))
                report['runs'][label]={'variant_sha256':digest(variant_path),'result':result}
                (a.output/'causal-comparison.json').write_text(json.dumps(report,indent=2),encoding='utf-8')
                print(label,result['outcomes'].get(CASE),result.get('exit'),flush=True)
        finally:
            modified.write_bytes(original_bytes)
            if digest(orig)!=EXPECTED or digest(modified)!=EXPECTED:
                raise SystemExit('original protection check failed')
    return 0

if __name__=='__main__': raise SystemExit(main())
