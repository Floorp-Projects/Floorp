import os
from pathlib import Path
import contract,design_schema
inputs=contract.read_json(Path('diagnostic-inputs.json'))
sample=contract.read_json(Path('tools/agentic_qa/trial_designs.json'))[-1]
items=[]
for row in inputs['cases']:
    design_schema.validate_steps(row['steps'])
    items.append(design_schema.compile_case(dict(row,targets=sorted(inputs['builds']),path='diagnostic',line='diagnostic',rationale='isolated adapter exercise only')))
design_schema.validate_steps(sample['case']['steps'], supplemental=True)
items.append(design_schema.compile_case(sample['case']))
plan=dict(mode='pr-trial',head=next(iter(inputs['builds'].values()))['head'],run=int(os.environ['GITHUB_RUN_ID']),
          attempt=int(os.environ['GITHUB_RUN_ATTEMPT']),candidates=inputs['builds'],cases=items)
dest=Path('_dist/agentic-qa/plan.json')
dest.parent.mkdir(parents=True)
dest.write_bytes(contract.canonical(plan))
with open(os.environ['GITHUB_ENV'],'a') as env:
    print('QA_PLAN_SHA='+contract.digest(plan),file=env)
    print('BUILD_ARTIFACT='+str(inputs['builds'][os.environ['QA_TARGET']]['artifact']),file=env)
