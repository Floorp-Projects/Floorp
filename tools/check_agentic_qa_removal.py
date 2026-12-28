# SPDX-License-Identifier: MPL-2.0
"""Local review checks for the Agentic QA withdrawal proposal.

This file is intentionally not named test_*.py and is not referenced by CI.
Run it manually from the repository root with:
    python3 -B tools/check_agentic_qa_removal.py
"""
from pathlib import Path
import re
import subprocess
import unittest


ROOT = Path(__file__).resolve().parents[1]
SELF = "tools/check_agentic_qa_removal.py"

REMOVED = (
    ".github/workflows/agentic_qa.yml",
    ".github/workflows/agentic_qa_pr.yml",
    ".github/workflows/agentic_qa_product.yml",
    ".github/workflows/agentic_qa_queue.yml",
    ".github/workflows/pr_qa_candidate.yml",
    ".github/workflows/qa_infrastructure.yml",
    ".github/daylight/_qa",
    "_qa",
    "browser-features/chrome/common/panel-sidebar/_qa",
    "browser-features/chrome/common/workspaces/_qa",
    "browser-features/pages-settings/src/app/pwa/_qa",
    "tools/agentic_qa",
)

ACTIVE_TERMS = (
    "agentic_qa",
    "agentic-qa",
    "Agentic QA",
    "AGENTIC_QA",
    "PR_QA",
    "pr_qa_candidate",
    "qa_infrastructure",
    "qa-infrastructure",
    "WINDSURF_API_KEY",
    "Mira QA",
    "_qa/cases.yaml",
)

SKILLS = ("floorp-qa-create", "floorp-qa-run", "floorp-qa-audit")


def tracked_files():
    try:
        out = subprocess.check_output(["git", "ls-files"], cwd=ROOT, text=True, stderr=subprocess.DEVNULL)
        return [line for line in out.splitlines() if line and (ROOT / line).is_file()]
    except (OSError, subprocess.CalledProcessError):
        return [str(p.relative_to(ROOT)) for p in ROOT.rglob("*") if p.is_file() and ".git" not in p.parts]


def workflow_text(name):
    return (ROOT / ".github/workflows" / name).read_text(encoding="utf8")


def job_block(text, job_id):
    lines = text.splitlines()
    start = lines.index(f"  {job_id}:")
    end = len(lines)
    for index in range(start + 1, len(lines)):
        if re.match(r"^ {2}[A-Za-z0-9_-]+:\s*$", lines[index]):
            end = index
            break
    return "\n".join(lines[start:end])


class RemovalProposal(unittest.TestCase):
    def test_withdrawn_paths_are_absent(self):
        present = [path for path in REMOVED if (ROOT / path).exists()]
        self.assertEqual(present, [])

    def test_no_active_controller_or_mandatory_case_references_remain(self):
        hits = []
        for name in tracked_files():
            if name == SELF:
                continue
            path = ROOT / name
            try:
                text = path.read_text(encoding="utf8")
            except (OSError, UnicodeDecodeError):
                continue
            for term in ACTIVE_TERMS:
                if term in text or term in name:
                    hits.append(f"{name}: {term}")
        self.assertEqual(hits, [])

    def test_no_tracked_qa_case_directory_remains(self):
        case_paths = [name for name in tracked_files() if "/_qa/" in f"/{name}"]
        self.assertEqual(case_paths, [])

    def test_reusable_workflow_references_exist(self):
        missing = []
        for path in sorted((ROOT / ".github/workflows").glob("*.yml")):
            for target in re.findall(r"uses:\s*\./\.github/workflows/([^\s]+)", path.read_text(encoding="utf8")):
                if not (ROOT / ".github/workflows" / target).is_file():
                    missing.append(f"{path.name}: {target}")
        self.assertEqual(missing, [])

    def test_conventional_pr_and_queue_checks_are_preserved(self):
        colocated = workflow_text("colocated_runner_test.yml")
        triggers = colocated.split("permissions:", 1)[0]
        self.assertIn("  pull_request:", triggers)
        self.assertIn("  merge_group:\n    types: [checks_requested]", triggers)
        for key in ("smoke", "native-runtime", "macos-integration", "macos-gate", "floorp-build"):
            job_block(colocated, key)
        self.assertNotIn("\n  infrastructure:\n", colocated)
        self.assertIn("    name: Native Runtime / ${{ matrix.runner }}", job_block(colocated, "native-runtime"))
        self.assertIn("    name: Native Runtime / macos-latest", job_block(colocated, "macos-gate"))

        product = workflow_text("firefox_product_gate.yml")
        triggers = product.split("permissions:", 1)[0]
        self.assertIn("  pull_request:", triggers)
        self.assertIn("  merge_group:\n    types: [checks_requested]", triggers)
        cohort = job_block(product, "firefox-product-cohort")
        self.assertIn("    name: firefox-product-cohort (linux-x86_64)", cohort)
        self.assertIn("    needs: [runtime, assemble]", cohort)
        self.assertIn("always()", cohort)

    def test_release_publish_and_signing_boundaries_are_preserved(self):
        release = workflow_text("package_and_publish_release.yml")
        self.assertNotIn("\n  agentic-qa:\n", release)
        publish = job_block(release, "publish")
        self.assertIn("uses: ./.github/workflows/publish_release.yml", publish)
        self.assertIn("    needs: assemble-release-bundle", publish)
        self.assertIn("needs.assemble-release-bundle.result == 'success'", publish)
        for key in ("KEYMASK", "GPG_SEC", "GPG_SSB", "PPA_FTP_URL", "PPA_FTP_USER", "PPA_FTP_PASS"):
            self.assertIn(key + ":", publish)
        for key in ("SIGNPATH_API_TOKEN", "APPLE_DEVELOPER_P12_BASE64", "APPLE_PROVISIONING_PROFILE_BASE64"):
            self.assertIn(key, release)

    def test_package_workflow_has_no_pr_qa_mode(self):
        text = workflow_text("package.yml")
        self.assertNotIn("pr_qa", text)
        self.assertNotIn("PR_QA", text)
        for key in ("SIGNPATH_API_TOKEN", "APPLE_DEVELOPER_P12_BASE64"):
            self.assertIn(key, text)

    def test_skills_are_explicitly_invoked_optional_proposals(self):
        skill_requirements = {
            "floorp-qa-create": (
                "user-supplied specification",
                "manual QA matrix",
            ),
            "floorp-qa-run": (
                "A pre-existing QA plan is not required",
                "trusted local build",
                "temporary profile",
                "create, switch, and close tabs",
                "local pages",
                "back and forward",
                "terminate the browser",
                "temporary artifacts",
                "observations, evidence, and not-performed items",
                "real profiles",
                "other applications",
            ),
            "floorp-qa-audit": (
                "A pre-existing QA plan is not required",
                "base/head diff",
                "callers",
                "impact",
                "regression",
                "test coverage",
                "evidence line",
            ),
        }
        display_requirements = {
            "floorp-qa-create": ("任意計画のみ",),
            "floorp-qa-run": ("基本動作", "一時プロファイル"),
            "floorp-qa-audit": ("base/head差分", "根拠行"),
        }
        for skill in SKILLS:
            base = ROOT / ".agents/skills" / skill
            doc = (base / "SKILL.md").read_text(encoding="utf8")
            normalized = re.sub(r"\s+", " ", doc)
            self.assertIn(f"name: {skill}", doc.split("---", 2)[1])
            self.assertIn("explicitly invoked", normalized)
            self.assertIn("optional", normalized)
            self.assertIn("Do not invoke another Skill", normalized)
            for phrase in skill_requirements[skill]:
                self.assertIn(phrase, normalized)
            for term in ("Mira", "controller", "mandatory", "required status", "automatic posting"):
                self.assertNotIn(term, doc)
            policy = (base / "agents/openai.yaml").read_text(encoding="utf8")
            self.assertIn("policy:\n  allow_implicit_invocation: false", policy)
            for phrase in display_requirements[skill]:
                self.assertIn(phrase, policy)


if __name__ == "__main__":
    unittest.main(verbosity=2)
