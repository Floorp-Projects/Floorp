# SPDX-License-Identifier: MPL-2.0
"""No network or Devin credentials are needed for these controller contract tests."""

import os
from pathlib import Path
import shlex
import sys
import tempfile
import unittest
from unittest.mock import patch

import devin


# A real child process exchanges ACP messages, with synthetic model output.
FAKE = r'''
import json, os, sys, time
def send(**fields):
    print(json.dumps(dict(jsonrpc="2.0", **fields)), flush=True)
def request(method):
    message = json.loads(input())
    assert message["method"] == method
    return message["params"]
def update(session="abc", **event):
    send(method="session/update", params=dict(sessionId=session, update=event))
assert not {"GH_TOKEN", "GITHUB_ENV"} & os.environ.keys()
assert not os.listdir()
args = sys.argv
assert args[args.index("--model")+1] == "swe-2-flash-medium"
with open(args[args.index("--config")+1]) as f:
    assert {"read","edit","exec","mcp__*"} <= set(json.load(f)["permissions"]["deny"])
mode = os.environ["WINDSURF_API_KEY"]
assert request("initialize")["clientCapabilities"] == {}
send(id=1, result=dict(protocolVersion=1))
assert request("session/new")["mcpServers"] == []
config = [dict(id="model", currentValue="other" if mode == "fallback" else "swe-2-flash-medium")]
send(id=2, result=dict(sessionId="abc", configOptions=config))
if mode == "multi":
    for i in range(3, 12):
        msg = json.loads(input())
        assert msg["method"] == "session/prompt" and msg["id"] == i
        assert msg["params"]["sessionId"] == "abc"
        assert json.loads(msg["params"]["prompt"][1]["text"]) == {"untrusted_data": i}
        update(sessionUpdate="agent_message_chunk", content=dict(type="text", text=json.dumps({"ok": i})))
        send(id=i, result=dict(stopReason="end_turn"))
    sys.exit(0)
prompt = request("session/prompt")["prompt"]
assert json.loads(prompt[1]["text"]) == {"untrusted_data":{"text":"untrusted"}}
if mode == "permission": send(id=4, method="session/request_permission", params={})
if mode == "tool": update(sessionUpdate="tool_call")
if mode == "timeout": time.sleep(10)
if mode == "rpc": send(id=3, error={"message":"untrusted"})
if mode == "drift": update(sessionUpdate="config_option_update", configOptions=[])
update(sessionUpdate="agent_thought_chunk", content={"type":"text","text":"private"})
for chunk in ['{"choice":', '1,"choice":2}' if mode=="duplicate" else '1}']:
    update(session="xyz" if mode == "wrong" else "abc", sessionUpdate="agent_message_chunk",
           content=dict(type="text",text=chunk))
send(id=3, result=dict(stopReason="cancelled" if mode == "stop" else "end_turn"))
'''


@unittest.skipUnless(sys.platform.startswith("linux"), "Ubuntu controller")
class AcpTest(unittest.TestCase):
    def setUp(self):
        binary = Path(self.enterContext(tempfile.TemporaryDirectory())) / "devin"
        script = binary.with_suffix(".py")
        script.write_text(FAKE)
        binary.write_text(f'#!/bin/sh\nexec {shlex.quote(sys.executable)} -I {shlex.quote(str(script))} "$@"\n')
        binary.chmod(0o700)
        self.enterContext(patch.dict(os.environ, PATH=str(binary.parent), GH_TOKEN="untrusted",
                                     GITHUB_ENV="untrusted", WINDSURF_API_KEY="ok"))

    def call(self):
        return devin.ask("choose a step", {"text": "untrusted"})

    def test_missing_key_or_unpinned_binary(self):
        with self.assertRaisesRegex(ValueError, "checksum"):
            self.call()
        del os.environ["WINDSURF_API_KEY"]
        with self.assertRaisesRegex(ValueError, "credential"):
            self.call()

    def test_single_turn(self):
        with patch("devin._verify"):
            self.assertEqual(self.call(), ("abc", {"choice": 1}))

    def test_fail_closed_without_echoing_content(self):
        with patch("devin._verify"), patch("devin.TURN_SECONDS", 1):
            for mode in ("fallback", "drift", "permission", "tool", "rpc", "wrong", "stop", "duplicate", "timeout"):
                with self.subTest(mode=mode):
                    os.environ["WINDSURF_API_KEY"] = mode
                    with self.assertRaises(ValueError) as exc:
                        self.call()
                    self.assertNotIn("untrusted", str(exc.exception))

    def test_dialogue_cap_and_sequencing(self):
        async def dialogue(send):
            for i in range(3, end):
                answer = await send("test", i)
                self.assertEqual(answer, {"ok": i})
            return answer

        with patch("devin._verify"), patch.dict(os.environ, WINDSURF_API_KEY="multi"):
            end = 12
            self.assertEqual(devin.ask("", None, dialogue=dialogue), ("abc", {"ok": 11}))
            end = 13
            with self.assertRaises(ValueError):
                devin.ask("", None, dialogue=dialogue)
