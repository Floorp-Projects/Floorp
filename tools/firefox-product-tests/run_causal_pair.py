"""Independent causal measurement only: never a substitute for the 289-case gate."""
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

CASE=runner.SPLIT_VIEW_KEYBOARD_TEST
EXPECTED='e03a41816a489c10626c7d24a1be0cfb7068d24f7d9804b832d4a47adafde3da'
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
    original_candidates=[p for p in support.rglob(Path(CASE).name) if p.is_file() and len(p.parts)>0 and str(p).replace(os.sep,'/').endswith(CASE)]
    if len(original_candidates)!=1 or digest(original_candidates[0])!=EXPECTED:
        raise SystemExit('exact packaged original not uniquely identified')
    orig=original_candidates[0]; a.output.mkdir(parents=True,exist_ok=False)
    # Do not upload the complete copied test package as evidence. This is an
    # independently created temporary directory, never the original support.
    temp_support = tempfile.TemporaryDirectory(prefix='splitter-diagnostic-support-', dir=support.parent)
    copied_support=Path(temp_support.name)/'support'
    shutil.copytree(support,copied_support,symlinks=True)
    modified=copied_support/orig.relative_to(support)
    if not modified.resolve().is_relative_to(copied_support.resolve()) or modified.is_symlink():
        raise SystemExit('diagnostic target outside isolated copy')
    original_bytes=orig.read_bytes()
    plan=json.loads(cohort.PLAN.read_text(encoding='utf-8'))
    tabs=next(c for c in plan['cohorts'] if c['id']=='tabs')
    report={'kind':'diagnostic-only','experiment':'controlled-navigation-order','primary-verdict':'independent-only-never-altered','headless-preliminary':a.headless_preliminary,'original-sha256':EXPECTED,'runs':{}}
    try:
        for label,binary in [('product',product),('daily',daily)]:
            for variant in ('focus-after-navigation','focus-before-navigation'):
                if runner.product_processes(binary.parent):
                    raise SystemExit('existing product processes: do not interfere')
                variant_path=Path(__file__).parent/f'splitter-{variant}.js'
                modified.write_bytes(variant_path.read_bytes())
                output=a.output/f'{label}-{variant}'; output.mkdir()
                jobs=cohort.commands([tabs],copied_support,Path(sys.executable),binary,output,16)
                job,=[j for j in jobs if CASE in j['cases']]
                if job['id']!='tabs-007' or len(job['cases'])!=16:
                    raise SystemExit('wrong diagnostic batch')
                opts=['--setenv','MOZ_LOG=timestamp,Focus:4,FocusNavigation:4']
                if a.headless_preliminary: opts+=['--setenv','MOZ_HEADLESS=1']
                trace_job={**job,'argv':[*job['argv'],*opts]}
                result=runner.run_job(trace_job,binary.parent,a.timeout,dict(os.environ))
                report['runs'][f'{label}-{variant}']={'variant_sha256':digest(variant_path),'result':result}
                (a.output/'causal-comparison.json').write_text(json.dumps(report,indent=2),encoding='utf-8')
                print(label,variant,result['outcomes'].get(CASE),result.get('exit'),flush=True)
    finally:
        modified.write_bytes(original_bytes)
        if digest(orig)!=EXPECTED or digest(modified)!=EXPECTED:
            raise SystemExit('original protection check failed')
        temp_support.cleanup()
    return 0

if __name__=='__main__': raise SystemExit(main())
