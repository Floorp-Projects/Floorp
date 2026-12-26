# SPDX-License-Identifier: MPL-2.0
"""Pinned CPU image reader for a separate uncredentialed Ubuntu runner step."""
import hashlib
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import tarfile
import tempfile


_HF = ("https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/"
       "52d6c8ffea26cc873ac5ad116f8631268d7eb503/")
_FILES = {
    "runtime.tar.gz": ("https://github.com/ggml-org/llama.cpp/releases/download/b13494/"
                       "llama-b13494-bin-ubuntu-x64.tar.gz", 24789697,
                       "915b07b75f909bde5609a7632738b19c3beff3f802b0af9cf014d39669248cb1"),
    "model.gguf": (_HF + "Qwen3VL-2B-Instruct-Q4_K_M.gguf", 1107409952,
                   "089d75c52f4b7ffc56ba998ffc50aae89fcafc755f9e7208aacca281dca6c2ae"),
    "vision.gguf": (_HF + "mmproj-Qwen3VL-2B-Instruct-Q8_0.gguf", 445053216,
                    "f9a68fabba69c3b81e153367b2c7521030b0fa8bb0de400c9599c8e6725f9c82"),
}
_ENV = {"PATH": "/usr/bin:/bin", "LANG": "C"}


def _download(path):
    url, size, sha = _FILES[path.name]
    with path.open("xb") as output:
        result = subprocess.run([
            "/usr/bin/curl", "--disable", "--silent", "--fail", "--location",
            "--proto", "=https", "--proto-redir", "=https", "--max-redirs", "5",
            "--connect-timeout", "20", "--max-time", "240", "--max-filesize", str(size), url,
        ], stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.DEVNULL, env=_ENV, timeout=250)
    with path.open("rb") as stream:
        if (result.returncode or path.stat().st_size != size
                or hashlib.file_digest(stream, "sha256").hexdigest() != sha):
            raise ValueError("Vision download failed verification")
    path.chmod(0o444)


def _unpack(archive, folder):
    # Never extract links or accept archive paths as destinations. Materialize
    # the bundle's versioned library aliases only from verified regular files.
    aliases = {}
    seen = set()
    total = 0
    with tarfile.open(archive, "r:gz") as package:
        for member in package:
            if member.isdir() and member.name == "llama-b13494":
                continue
            match = re.fullmatch(r"llama-b13494/([A-Za-z0-9_.-]+)", member.name)
            if not match or match[1] in (".", "..") or match[1] in seen or len(seen) >= 128:
                raise ValueError("Invalid vision bundle path")
            name = match[1]
            seen.add(name)
            library = name.startswith("lib") and ".so" in name
            if member.issym() and library and re.fullmatch(r"lib[A-Za-z0-9_.-]+\.so[.0-9]*", member.linkname):
                aliases[name] = member.linkname
                continue
            total += member.size
            if not member.isreg() or member.size < 0 or total > 256 * 1024**2:
                raise ValueError("Invalid vision bundle entry")
            if not library and name != "llama-mtmd-cli":
                continue
            path = folder / name
            with package.extractfile(member) as source, path.open("xb") as output:
                shutil.copyfileobj(source, output)
            path.chmod(0o444 if library else 0o555)
    for name, target in aliases.items():
        visited = {name}
        while target in aliases:
            if target in visited:
                raise ValueError("Circular vision library alias")
            visited.add(target)
            target = aliases[target]
        if target not in seen or not (folder / target).is_file():
            raise ValueError("Missing vision library")
        os.link(folder / target, folder / name)
    if not (folder / "llama-mtmd-cli").is_file():
        raise ValueError("Missing vision CLI")


# Only system tools run before the UID change. The child sees a read-only
# runtime, empty home, its own procfs and no host working directory. The
# prompt is one positional argument, never interpreted as shell source.
_ISOLATE = """
ulimit -c 0
ulimit -f 64
/usr/bin/mount --bind /usr usr
/usr/bin/mount -o remount,bind,ro,nosuid,nodev usr
/usr/bin/mount --bind runtime runtime
/usr/bin/mount -o remount,bind,ro,nosuid,nodev runtime
/usr/bin/mount -o remount,ro,nosuid,nodev,noexec proc
exec /usr/bin/setpriv --no-new-privs /usr/sbin/chroot --userspec=65534:65534 --groups=65534 . \
    /usr/bin/env -i -C /work HOME=/empty LANG=C.UTF-8 """
_OCR = _ISOLATE + "OMP_THREAD_LIMIT=1 /usr/bin/tesseract /work/input.png stdout -l eng --psm 11"
_JAIL = _ISOLATE + """LD_LIBRARY_PATH=/runtime \
    /runtime/llama-mtmd-cli -m /model.gguf --mmproj /vision.gguf --image /work/input.png \
    -t 4 -c 4096 --temp 0 -n 128 --offline --no-warmup --image-max-tokens 512 -p "$1"
"""


class Engine:
    def __enter__(self):
        if platform.system() != "Linux" or platform.machine() != "x86_64":
            raise RuntimeError("Vision requires Linux x86_64")
        self._temp = tempfile.TemporaryDirectory(prefix="qa-vision-", dir="/tmp")
        try:
            root = Path(self._temp.name)
            jail = root / "jail"
            jail.mkdir()
            jail.chmod(0o755)
            for name in ("usr", "proc", "runtime", "empty", "work"):
                (jail / name).mkdir()
                (jail / name).chmod(0o755)
            for name in ("lib", "lib64"):
                (jail / name).symlink_to("usr/" + name)
            archive = root / "runtime.tar.gz"
            _download(archive)
            _unpack(archive, jail / "runtime")
            for name in ("model.gguf", "vision.gguf"):
                _download(jail / name)
            self._jail = jail
            return self
        except BaseException:
            self._temp.cleanup()
            raise

    def __exit__(self, *exc):
        self._jail = None
        self._temp.cleanup()

    def inspect(self, png_bytes, prompt):
        return self._read(png_bytes, prompt, _JAIL)

    def read_text(self, png_bytes):
        return self._read(png_bytes, "ocr", _OCR)

    def _read(self, png_bytes, prompt, script):
        if (not isinstance(png_bytes, bytes) or not png_bytes.startswith(b"\x89PNG\r\n\x1a\n")
                or len(png_bytes) > 8 * 1024**2 or not isinstance(prompt, str)
                or not prompt.strip() or "\0" in prompt or len(prompt.encode()) > 8192):
            raise ValueError("Invalid vision input")
        jail = self._jail
        image = jail / "work/input.png"
        try:
            with image.open("xb") as stream:
                stream.write(png_bytes)
            image.chmod(0o444)
            # The privileged watchdog encloses unshare, so even PID 1 in
            # the private namespace is forcibly terminated on timeout.
            with tempfile.TemporaryFile() as output:
                result = subprocess.run([
                    "/usr/bin/sudo", "-n", "/usr/bin/timeout", "--signal=KILL", "90",
                    "/usr/bin/unshare", "--net", "--ipc", "--pid", "--fork", "--kill-child=KILL",
                    "--mount", "--propagation", "private", "--mount-proc=" + str(jail / "proc"),
                    "/bin/sh", "-ec", script, "vision", prompt,
                ], cwd=jail, env=_ENV, stdin=subprocess.DEVNULL, stdout=output,
                    stderr=subprocess.DEVNULL, timeout=105)
                output.seek(0)
                data = output.read(16385)
            if result.returncode or len(data) > 16384:
                raise ValueError("Vision inference failed")
            answer = data.decode("utf-8").strip()
            if (not answer and script != _OCR) or "\0" in answer:
                raise ValueError("Invalid vision response")
            return answer
        except (subprocess.SubprocessError, OSError, UnicodeError):
            raise ValueError("Vision inference failed") from None
        finally:
            image.unlink(missing_ok=True)
