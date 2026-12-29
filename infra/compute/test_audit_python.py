import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from packaging.requirements import Requirement

import audit_python


class AuditTests(unittest.TestCase):
    def test_graph_applies_environment_and_optional_markers(self):
        packages = {
            "parent": SimpleNamespace(requires=["child", "windows; sys_platform == 'win32'", "optional; extra == 'extras'"]),
            "child": SimpleNamespace(requires=None),
            "windows": SimpleNamespace(requires=None),
            "optional": SimpleNamespace(requires=None),
        }
        windows = {"sys_platform": "win32"}
        graph, missing = audit_python.dependency_graph([Requirement("parent[extras]")], packages, windows)
        self.assertEqual(graph, {"parent", "child", "windows", "optional"})
        self.assertFalse(missing)
        graph, _ = audit_python.dependency_graph([Requirement("parent")], packages, {"sys_platform": "linux"})
        self.assertEqual(graph, {"parent", "child"})

    def test_conflicting_pins_fail_closed(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "requirements.txt").write_text("a==1.0", encoding="utf-8")
            (root / "requirements-dev.txt").write_text("a==2.0", encoding="utf-8")
            with self.assertRaises(ValueError):
                audit_python.pins(root)

    def test_advisory_or_unknown_never_returns_success(self):
        report = {"missing": [], "mismatches": {}, "unpinned_installed": [], "unexpected_installed": []}
        self.assertEqual(audit_python.status({**report, "results": [{"advisories": []}]}), 0)
        self.assertEqual(audit_python.status({**report, "results": [{"advisories": [{"id": "test"}]}]}), 1)
        self.assertEqual(audit_python.status({**report, "results": [{"error": "TimeoutError"}]}), 2)
        self.assertEqual(audit_python.status({**report, "missing": ["fixture"], "results": []}), 2)

    def test_failed_feed_is_unverified_even_if_request_raises(self):
        with patch("urllib.request.OpenerDirector.open", side_effect=TimeoutError):
            result = audit_python.advisories("fixture", "1.0")
        self.assertEqual(result["error"], "TimeoutError")
        self.assertNotIn("advisories", result)
