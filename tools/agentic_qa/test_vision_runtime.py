# SPDX-License-Identifier: MPL-2.0
"""Offline checks. No model downloads, host credentials or real user images."""
import hashlib
import io
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import vision_runtime as vr


PNG = b"\x89PNG\r\n\x1a\nfixture"


class Runtime(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))

    def test_public_pins_and_anonymous_download(self):
        self.assertEqual([meta[1] for meta in vr._FILES.values()], [24789697, 1107409952, 445053216])
        for url, _, sha in vr._FILES.values():
            self.assertTrue(url.startswith(("https://github.com/ggml-org/llama.cpp/releases/download/b13494/",
                                            "https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/"
                                            "52d6c8ffea26cc873ac5ad116f8631268d7eb503/")))
            self.assertRegex(sha, r"^[a-f0-9]{64}$")
        pin = ("https://example.invalid/file", 3, hashlib.sha256(b"abc").hexdigest())
        for n, (body, code) in enumerate(((b"", 0), (b"abcd", 0), (b"abd", 0), (b"abc", 1), (b"abc", 0))):
            path = self.root / str(n)

            def fetch(argv, **kwargs):
                self.assertEqual(argv[0:2], ["/usr/bin/curl", "--disable"])
                self.assertEqual(argv[-3:], ["--max-filesize", "3", pin[0]])
                self.assertEqual(argv[argv.index("--proto-redir")+1], "=https")
                self.assertEqual(kwargs["stderr"], subprocess.DEVNULL)
                self.assertLessEqual(kwargs["timeout"], 250)
                self.assertEqual(set(kwargs["env"]), {"PATH", "LANG"})
                kwargs["stdout"].write(body)
                return SimpleNamespace(returncode=code)

            with patch.dict(vr._FILES, {path.name: pin}), patch.object(vr.subprocess, "run", fetch):
                if n == 4:
                    vr._download(path)
                    self.assertEqual(path.read_bytes(), b"abc")
                else:
                    with self.assertRaisesRegex(ValueError, "verification"):
                        vr._download(path)

    def archive(self, contents):
        archive = self.root / "archive.tar.gz"
        with tarfile.open(archive, "w:gz") as package:
            for name, payload in contents:
                item = tarfile.TarInfo("llama-b13494/" + name)
                if isinstance(payload, str):
                    item.type, item.linkname = tarfile.SYMTYPE, payload
                    package.addfile(item)
                else:
                    item.size = len(payload)
                    package.addfile(item, io.BytesIO(payload))
        return archive

    def test_only_regular_binary_and_local_library_aliases(self):
        archive = self.archive([("llama-mtmd-cli", b"cli"), ("llama-server", b"other"),
                                ("liba.so", "liba.so.1"), ("liba.so.1", "liba.so.1.2"),
                                ("liba.so.1.2", b"lib")])
        vr._unpack(archive, self.root)
        self.assertFalse((self.root / "llama-server").exists())
        self.assertEqual((self.root / "liba.so").read_bytes(), b"lib")
        self.assertFalse((self.root / "liba.so").is_symlink())

    def test_unsafe_or_incomplete_bundle_stops(self):
        for n, entries in enumerate(([("../escape", b"x")], [("liba.so", "/outside")],
                                     [("liba.so", "liba.so")], [("liba.so", "libb.so")],
                                     [("liba.so", b"a"), ("liba.so", b"b")],
                                     [("llama-mtmd-cli", "liba.so")], [("other", b"x")])):
            folder = self.root / str(n)
            folder.mkdir()
            with self.assertRaises(ValueError):
                vr._unpack(self.archive(entries), folder)
        self.assertFalse((self.root / "escape").exists())

    def engine(self):
        engine = vr.Engine()
        engine._jail = self.root
        (self.root / "work").mkdir()
        if os.name == "nt":
            # Windows treats POSIX 0444 as a delete lock.
            self.enterContext(patch.object(Path, "chmod"))
        return engine

    def test_text_reader_is_isolated_and_cannot_replace_visual_inference(self):
        engine = self.engine()
        with patch.object(vr.subprocess, "run", return_value=SimpleNamespace(returncode=0)) as run:
            self.assertEqual(engine.read_text(PNG), "")
            argv = run.call_args.args[0]
            self.assertIn("--net", argv)
            self.assertIn("--userspec=65534:65534", argv[-3])
            self.assertIn("/usr/bin/tesseract /work/input.png", argv[-3])
            self.assertNotIn("LD_LIBRARY_PATH", argv[-3])
            with self.assertRaises(ValueError):
                engine.inspect(PNG, "ocr")
            run.return_value.returncode = 1
            with self.assertRaises(ValueError):
                engine.read_text(PNG)
        self.assertFalse((self.root / "work/input.png").exists())

    def test_one_image_no_shell_interpolation_or_credentials(self):
        engine = self.engine()
        prompt = "Describe $(echo untrusted) and 'quotes'"

        def infer(argv, **kwargs):
            self.assertEqual(argv[:2], ["/usr/bin/sudo", "-n"])
            for flag in ("--net", "--pid", "--kill-child=KILL", "--mount", "--signal=KILL"):
                self.assertIn(flag, argv)
            self.assertEqual(argv[-1], prompt)
            script = argv[-3]
            self.assertNotIn(prompt, script)
            for option in ("--userspec=65534:65534", "env -i", "--no-new-privs", "HOME=/empty",
                           "-C /work", "bind,ro,nosuid,nodev", "-p \"$1\"", "--offline", "--no-warmup",
                           "--image-max-tokens 512", "-t 4 -c 4096 --temp 0 -n 128"):
                self.assertIn(option, script)
            self.assertEqual(kwargs["cwd"], self.root)
            self.assertEqual(set(kwargs["env"]), {"LANG", "PATH"})
            self.assertEqual(kwargs["stderr"], subprocess.DEVNULL)
            self.assertEqual(kwargs["stdin"], subprocess.DEVNULL)
            self.assertEqual((self.root / "work/input.png").read_bytes(), PNG)
            kwargs["stdout"].write(b"  One tab is visible.\n")
            return SimpleNamespace(returncode=0)

        with patch.object(vr.subprocess, "run", infer):
            self.assertEqual(engine.inspect(PNG, prompt), "One tab is visible.")
            self.assertFalse((self.root / "work/input.png").exists())

    def test_failure_closed_and_cleanup(self):
        engine = self.engine()
        with patch.object(vr.subprocess, "run") as run:
            for png, prompt in ((b"invalid", "ok"), (PNG, ""), (PNG, "x"*8193), (PNG, "a\0b")):
                with self.assertRaises(ValueError):
                    engine.inspect(png, prompt)
            run.assert_not_called()
        for body, code in ((b"private", 137), (b"", 0), (b"\xff", 0), (b"x"*16385, 0), (b"", None)):
            def fail(argv, **kwargs):
                if code is None:
                    raise subprocess.TimeoutExpired("private", 105)
                kwargs["stdout"].write(body)
                return SimpleNamespace(returncode=code)
            with patch.object(vr.subprocess, "run", fail), self.assertRaisesRegex(ValueError, "vision|Vision"):
                engine.inspect(PNG, "private")
            self.assertFalse((self.root / "work/input.png").exists())

    @unittest.skipUnless(os.name == "posix", "Ubuntu jail uses POSIX symlinks")
    def test_cleanup_on_failed_setup_and_caller_failure(self):
        with patch.object(vr.platform, "system", return_value="Linux"), \
                patch.object(vr.platform, "machine", return_value="x86_64"), \
                patch.object(vr, "_unpack"), patch.object(vr, "_download") as fetch:
            for error in (ValueError("download"), None):
                fetch.side_effect = error
                engine = vr.Engine()
                with self.assertRaises(ValueError):
                    with engine:
                        raise ValueError("caller")
                self.assertFalse(Path(engine._temp.name).exists())
