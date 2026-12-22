# SPDX-License-Identifier: MPL-2.0
"""Exercise Windows offline guards with synthetic data and no firewall cmdlets."""
import json
from pathlib import Path
import shutil
import subprocess
import unittest
from unittest.mock import patch

import yaml

import browser


HERE = Path(__file__).resolve().parent
WRAPPER = HERE / "offline.ps1"

# Never run offline.ps1 directly. Parse the rewritten text first, accepting
# only the mock commands, the profile filter and the rule ID generator.
HARNESS = r"""
$ErrorActionPreference = 'Stop'
$text = [Console]::In.ReadToEnd()
$errors = $null
$tree = [System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$null, [ref]$errors)
if ($errors) { throw 'Unexpected PowerShell syntax' }
foreach ($cmd in $tree.FindAll({param($a) $a -is [System.Management.Automation.Language.CommandAst]}, $true)) {
    if ($cmd.GetCommandName() -notin @('Mock-Profiles','Mock-Files','Mock-Create','Mock-Read','Where-Object')) {
        throw 'Unexpected command in wrapper'
    }
}
foreach ($call in $tree.FindAll({param($a) $a -is [System.Management.Automation.Language.InvokeMemberExpressionAst]}, $true)) {
    if ($call.Extent.Text -ne '[guid]::NewGuid()') { throw 'Unexpected method in wrapper' }
}
$mock = [scriptblock]::Create($text)
function Mock-Profiles {
    param($PolicyStore)
    $events.Add("profiles:$PolicyStore")
    if ($scenario -eq 'profile-error') { throw 'profile read failed' }
    if ($scenario -eq 'no-profiles') { return }
    [pscustomobject]@{Enabled='True'}
    [pscustomobject]@{Enabled=($scenario -ne 'disabled')}
    if ($scenario -eq 'unknown') { [pscustomobject]@{Enabled='NotConfigured'} }
}
function Mock-Files {
    param($LiteralPath, $Filter, [switch]$File, [switch]$Recurse)
    $events.Add("files:$LiteralPath/$Filter/$File/$Recurse")
    if ($scenario -ne 'empty') {
        [pscustomobject]@{FullName="$LiteralPath/candidate/Floorp.exe"}
        [pscustomobject]@{FullName="$LiteralPath/previous/bin/Child.exe"}
    }
}
function Mock-Create {
    param($Name, $DisplayName, $Direction, $Action, $Profile, $Program, $Enabled)
    $events.Add("create:$Name/$DisplayName/$Direction/$Action/$Profile/$Enabled/$Program")
    if ($scenario -eq 'create-error') { throw 'rule creation failed' }
}
function Mock-Read {
    param($Name, $PolicyStore)
    $events.Add("read:$Name/$PolicyStore")
    if ($scenario -eq 'read-error') { throw 'rule read failed' }
    if ($scenario -eq 'missing') { return }
    $action = if ($scenario -eq 'wrong-action') { 'Allow' } else { 'Block' }
    [pscustomobject]@{Action=$action; Enabled=($scenario -ne 'second-disabled' -or $events.Count -lt 6)}
}
$results = @{}
foreach ($scenario in 'self-hosted','outside','profile-error','no-profiles','disabled','unknown','empty',
                      'create-error','read-error','missing','wrong-action','second-disabled','valid') {
    $env:RUNNER_ENVIRONMENT = if ($scenario -eq 'self-hosted') { 'self-hosted' } else { 'github-hosted' }
    $env:GITHUB_ACTIONS = if ($scenario -eq 'outside') { 'false' } else { 'true' }
    $events = [System.Collections.Generic.List[string]]::new()
    $failure = ''
    try { & $mock -Installation 'fixture root' } catch { $failure = $_.Exception.Message }
    $results[$scenario] = @{events=$events; failure=$failure}
}
$results | ConvertTo-Json -Depth 4 -Compress
"""


class WindowsOffline(unittest.TestCase):
    def test_windows_route_follows_host_guard(self):
        path = HERE.parents[1] / ".github/workflows/agentic_qa_product.yml"
        job = yaml.load(path.read_bytes(), Loader=yaml.BaseLoader)["jobs"]["product"]
        step, = [s for s in job["steps"] if s.get("name") == "Exercise isolated Floorp profiles"]
        self.assertEqual(step["env"], {"QA_HOST": "${{ runner.environment }}"})
        markers = ['export RUNNER_ENVIRONMENT="$QA_HOST"',
                   '[[ "$RUNNER_ENVIRONMENT" == github-hosted ]] || exit 70',
                   'elif [[ "$RUNNER_OS" == Windows ]]; then', 'python -B tools/agentic_qa/product.py run']
        positions = [step["run"].index(marker) for marker in markers]
        self.assertEqual(positions, sorted(positions))

    def test_marker_and_browser_require_successful_wrapper(self):
        for success in (False, True):
            with self.subTest(success=success), patch.dict(browser.os.environ, {
                "RUNNER_ENVIRONMENT": "github-hosted", "GITHUB_ACTIONS": "true",
            }, clear=True), patch.object(browser.platform, "system", return_value="Windows"), \
                    patch.object(browser, "_target", return_value="windows-x64"), \
                    patch.object(browser, "_install", return_value=Path("fixture.exe")), \
                    patch.object(browser, "_case") as launch, patch.object(browser.subprocess, "run") as run:
                def wrapper(argv, *, check, timeout):
                    launch.assert_not_called()
                    self.assertNotIn("QA_OFFLINE", browser.os.environ)
                    self.assertEqual(argv[:-1], ["pwsh", "-NoProfile", "-File", WRAPPER])
                    self.assertTrue(argv[-1].is_dir())
                    self.assertIs(check, True)
                    self.assertGreater(timeout, 0)
                    if not success:
                        raise subprocess.CalledProcessError(1, argv)

                def execute():
                    browser.execute(None, None, {"target": "windows-x64"}, [{"key": "fixture.case"}],
                                    HERE, {"fixture.case": "binding"})

                run.side_effect = wrapper
                if success:
                    execute()
                    launch.assert_called_once()
                    self.assertEqual(browser.os.environ["QA_OFFLINE"], "Windows")
                else:
                    with self.assertRaises(subprocess.CalledProcessError):
                        execute()
                    self.assertNotIn("QA_OFFLINE", browser.os.environ)
                    launch.assert_not_called()
                run.assert_called_once()

    def test_guest_guards_creation_and_active_store_verification(self):
        code = WRAPPER.read_text(encoding="utf-8")
        self.assertLess(code.index('$ErrorActionPreference = "Stop"'), code.index("Get-NetFirewallProfile"))
        for command, mock in (("Get-NetFirewallProfile", "Mock-Profiles"), ("Get-ChildItem", "Mock-Files"),
                              ("New-NetFirewallRule", "Mock-Create"), ("Get-NetFirewallRule", "Mock-Read")):
            self.assertIn(command, code)
            code = code.replace(command, mock)
        self.assertNotIn("NetFirewall", code)
        pwsh = shutil.which("pwsh")
        self.assertIsNotNone(pwsh, "PowerShell Core required to verify Windows isolation")
        result = subprocess.run([pwsh, "-NoProfile", "-NonInteractive", "-Command", HARNESS],
                                input=code, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        rows = json.loads(result.stdout)
        outcomes = {
            "self-hosted": ("Requires a disposable Actions guest", 0),
            "outside": ("Requires a disposable Actions guest", 0),
            "profile-error": ("profile read failed", 1), "disabled": ("Windows firewall is disabled", 1),
            "no-profiles": ("No active Windows firewall profiles", 1),
            "unknown": ("Windows firewall is disabled", 1),
            "empty": ("No guest executables", 2), "create-error": ("rule creation failed", 3),
            "read-error": ("rule read failed", 4), "missing": ("Offline rule inactive", 4),
            "wrong-action": ("Offline rule inactive", 4), "second-disabled": ("Offline rule inactive", 6),
            "valid": ("", 6),
        }
        self.assertEqual(set(rows), set(outcomes))
        for name, (error, count) in outcomes.items():
            with self.subTest(scenario=name):
                self.assertEqual(rows[name]["failure"], error)
                self.assertEqual(len(rows[name]["events"]), count)
        events = rows["valid"]["events"]
        self.assertEqual(events[:2], ["profiles:ActiveStore", "files:fixture root/*.exe/True/True"])
        names = set()
        for i, path in ((2, "candidate/Floorp.exe"), (4, "previous/bin/Child.exe")):
            rule = events[i].split("/", 1)[0].removeprefix("create:")
            self.assertRegex(rule, r"^FloorpQA-[0-9a-f-]{36}$")
            self.assertNotIn(rule, names)
            names.add(rule)
            self.assertEqual(events[i], f"create:{rule}/{rule}/Outbound/Block/Any/True/fixture root/{path}")
            self.assertEqual(events[i+1], f"read:{rule}/ActiveStore")


if __name__ == "__main__":
    unittest.main()
