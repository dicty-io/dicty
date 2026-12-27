import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class GitServiceTests(unittest.TestCase):
    def test_loads_on_a_computer_without_git(self):
        """GitPython raises on import when Git is missing, which ended the engine at startup."""
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_PYTHON")}
        with tempfile.TemporaryDirectory() as empty:
            for name in [k for k in env if k.upper() == "PATH"]:
                del env[name]
            env["PATH"] = empty
            env["PYTHONPATH"] = os.path.join(ROOT, "integrations")
            result = subprocess.run(
                [sys.executable, "-c",
                 "from git_service import GitService; print(GitService().get_commit_info(['abc']))"],
                cwd=empty, env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "[]")


if __name__ == "__main__":
    unittest.main()
