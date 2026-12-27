import os
import re
import unittest
from unittest.mock import patch

import _bootstrap  # noqa: F401

from services import update_manager


class WindowsUpdateScriptTests(unittest.TestCase):
    def test_script_is_ascii_and_takes_its_paths_from_the_environment(self):
        script = update_manager.WINDOWS_UPDATE_SCRIPT
        script.encode("ascii")
        self.assertIn('start /wait "" "%DICTY_INSTALLER%" /P /UPDATE', script)
        self.assertNotIn("{", script)

    def test_dicty_comes_back_after_a_failed_installation(self):
        script = update_manager.WINDOWS_UPDATE_SCRIPT
        block = script[script.index('if "%INSTALL_EXIT%"=="0"'):]
        self.assertLess(re.search(r"^\)$", block, re.M).start(), block.index("Relaunching Dicty"))

    def test_environment_keeps_paths_as_they_are_and_drops_the_old_session(self):
        old = {
            "PATH": "x",
            "DICTY_SESSION_TOKEN": "old",
            "DICTY_DATA_DIR": "data",
            "_PYI_ARCHIVE_FILE": "engine",
        }
        installer = "C:\\Users\\Зоя\\AppData\\Local\\Temp\\Dicty_2.0.0_x64-setup.exe"
        with patch.dict(os.environ, old, clear=True):
            env = update_manager._windows_update_environment(installer, "C:\\pid")
        self.assertEqual(env, {
            "PATH": "x",
            "DICTY_DATA_DIR": "data",
            "DICTY_INSTALLER": installer,
            "DICTY_WHISPER_PID_FILE": "C:\\pid",
        })


if __name__ == "__main__":
    unittest.main()
