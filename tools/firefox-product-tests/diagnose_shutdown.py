"""Run one original batch against the previously assembled product and inspect shutdown."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading

import product_cohort as cohort
import run_product_cohort as runner


def capture_shutdown(raw_path, product_root, done, stack_path):
    marker = b"Received observer notification xpcom-shutdown-threads"
    while not done.wait(1):
        if not raw_path.exists():
            continue
        with raw_path.open("rb") as stream:
            stream.seek(max(0, raw_path.stat().st_size - 131072))
            lines = stream.read(131072).splitlines()
        for line in lines:
            if marker not in line:
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            process = re.fullmatch(r"GECKO\((\d+)\)", row.get("process", ""))
            if not process or done.wait(12):
                return
            pid = int(process[1])
            proc = Path(f"/proc/{pid}")
            try:
                if proc.stat().st_uid != os.getuid() or product_root not in (proc / "exe").resolve(strict=True).parents:
                    return
                libxul = []
                for mapping in (proc / "maps").read_text().splitlines():
                    fields = mapping.split(maxsplit=5)
                    if len(fields) == 6 and fields[5] == str(product_root / "libxul.so"):
                        first, last = (int(value, 16) for value in fields[0].split("-"))
                        libxul.append((first, last, int(fields[2], 16)))
            except OSError:
                return
            result = subprocess.run([
                "sudo", "-n", "timeout", "--kill-after=2s", "15s", "gdb", "-nx", "--batch",
                "-iex", "set auto-load off", "-iex", "set debuginfod enabled off",
                "-ex", "set pagination off", "-ex", "set print frame-arguments none",
                "-ex", "set filename-display basename", "-ex", "info threads", "-ex", "thread 1", "-ex", "bt 24",
                "-ex", "detach", "-p", str(pid),
            ], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, check=False)
            frames = []
            for line in result.stdout.splitlines():
                match = re.match(r"^#\d+\s+(0x[\da-fA-F]+)", line)
                if not match:
                    continue
                address = int(match[1], 16)
                for first, last, offset in libxul:
                    if first <= address < last:
                        line += f" [libxul file offset {address - first + offset:#x}]"
                        break
                frames.append(line)
            glean = any('"glean.mps"' in line for line in result.stdout.splitlines())
            stack = f"Main-thread stack after xpcom-shutdown-threads, gdb exit {result.returncode}\n"
            stack += f"Glean scheduler thread present: {glean}\n"
            stack += "\n".join(frames)
            stack_path.write_text(stack + "\n", encoding="utf-8")
            print(stack, flush=True)
            return


def main(batch):
    output = Path("evidence").resolve()
    product = Path("product/floorp/floorp").resolve()
    plan = json.loads(cohort.PLAN.read_text(encoding="utf-8"))
    groups = cohort.materialize(plan, Path("runtime").resolve())
    jobs = cohort.commands(groups, Path("support").resolve(), Path(sys.executable), product, output, 16)
    job = next(job for job in jobs if job["id"] == batch)
    raw_path = Path(job["argv"][job["argv"].index("--log-raw") + 1])
    minidumps = output / "minidumps"
    minidumps.mkdir(exist_ok=True)
    env = {**os.environ, "MINIDUMP_SAVE_PATH": str(minidumps),
           "MOZ_UPLOAD_DIR": str(output)}
    if batch == "tabs-003":
        env["XPCOM_MEM_LOG_CLASSES"] = "nsThread,Mutex"
        env["XPCOM_MEM_REFCNT_LOG"] = str(output / "thread-mutex-refcounts.log")

    done = threading.Event()
    observer = threading.Thread(
        target=capture_shutdown, args=(raw_path, product.parent, done, output / "shutdown-stack.txt"),
    )
    observer.start()
    try:
        result = runner.run_job(job, product.parent, 1200, env)
    finally:
        done.set()
        observer.join()
    verdict = runner.verdict([result], len(job["cases"]))
    (output / "diagnosis.json").write_text(json.dumps({"result": result, **verdict}, indent=2), encoding="utf-8")
    print(json.dumps({"batch": batch, "exit": result.get("exit"), "crashes": result.get("crashes"), **verdict}), flush=True)
    return 0 if verdict["verdict"] == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
