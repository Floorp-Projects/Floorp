# SPDX-License-Identifier: MPL-2.0
"""Supplemental text observations only. Never issue a status or a verdict."""
import sys, hashlib, os, tempfile, zipfile
from pathlib import Path
sys.path.insert(0,"tools/agentic_qa")
import transport,pr_build,contract,vision_report,vision_runtime
run=50614831716
targets=("linux-x64","windows-x64","macos-arm64")
def fetch():
    source=pr_build.github_api(f"actions/runs/{run}")
    assert source["head_sha"]=="732511be7c2d9a53e99387528c49a963203e97a7" and source["run_attempt"]==1 and source["conclusion"]=="success"
    items=pr_build.github_api(f"actions/runs/{run}/artifacts")["artifacts"]
    for t in targets:
        for k in ("results","pixels"):
            a,=[a for a in items if a["name"]==f"qa-{k}-{run}-1-{t}"]
            transport.download(f"actions/artifacts/{a['id']}/zip",Path(k+t+".zip"),a["digest"][7:],transport.RESULT_LIMIT)
def read():
    assert not any(os.getenv(k) for k in ("GH_TOKEN","GITHUB_TOKEN","WINDSURF_API_KEY"))
    out={}
    with tempfile.TemporaryDirectory(dir="/tmp") as d:
        reader=vision_runtime.Engine()
        root=Path(d)/"jail"
        root.mkdir(mode=0o755)
        for folder in ("usr","proc","runtime","empty","work"):
            (root/folder).mkdir(mode=0o755)
        for folder in ("lib","lib64"):
            (root/folder).symlink_to("usr/"+folder)
        reader._jail=root
        for t in targets:
            out[t]={}
            with zipfile.ZipFile("results"+t+".zip") as imgs,zipfile.ZipFile("pixels"+t+".zip") as data:
                meta=contract.json.loads(data.read(t+".json"),object_pairs_hook=contract.unique)
                for row in meta["frames"]:
                    key,name=row["label"].split("/")
                    if key not in vision_report.REGION_CASES:continue
                    info=imgs.getinfo(name)
                    assert info.file_size<=8388608
                    b=imgs.read(info)
                    contract.png(b)
                    assert hashlib.sha256(b).hexdigest()==row["sha256"]
                    regions=vision_report.region_readings(reader,b,horizontal=key in vision_report.HORIZONTAL_CASES)
                    vision_report.check_regions(regions,b,horizontal=key in vision_report.HORIZONTAL_CASES)
                    out[t][row["label"]]=dict(sha256=row["sha256"],region_ocr=regions)
            assert out[t]
    Path("regions.json").write_bytes(contract.canonical(out))
if sys.argv[1:]==["fetch"]:fetch()
else:read()
