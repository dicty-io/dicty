import os
import re
import subprocess
import sys
import tempfile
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
        with patch.dict(os.environ, old, clear=True), \
                patch.object(update_manager, "_update_result_path", return_value="C:\\result"), \
                patch.object(update_manager, "_installed_app_path", return_value="C:\\app.exe"):
            env = update_manager._windows_update_environment(installer, "C:\\pid")
        self.assertEqual(env, {
            "PATH": "x",
            "DICTY_DATA_DIR": "data",
            "DICTY_INSTALLER": installer,
            "DICTY_WHISPER_PID_FILE": "C:\\pid",
            "DICTY_UPDATE_RESULT": "C:\\result",
            "DICTY_APP": "C:\\app.exe",
        })

    def test_finds_the_app_the_engine_was_installed_with(self):
        with tempfile.TemporaryDirectory() as folder:
            engine = os.path.join(folder, "resources", "dicty_engine")
            os.makedirs(engine)
            app = os.path.join(folder, "dicty-client-tauri.exe")
            with patch.object(update_manager.sys, "executable", os.path.join(engine, "dicty_engine.exe")):
                self.assertEqual(update_manager._installed_app_path(), "")
                open(app, "w").close()
                self.assertEqual(update_manager._installed_app_path(), os.path.abspath(app))

    def test_a_failed_installation_is_told_once(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "result.txt")
            with patch.object(update_manager, "_update_result_path", return_value=path):
                self.assertIsNone(update_manager.take_install_error())
                with open(path, "w") as f:
                    f.write("216\n")
                self.assertIn("(code 216)", update_manager.take_install_error())
                self.assertIsNone(update_manager.take_install_error())

    @unittest.skipUnless(sys.platform == "win32", "runs a Windows batch file")
    def test_the_script_line_writes_the_exit_code(self):
        line = next(x.strip() for x in update_manager.WINDOWS_UPDATE_SCRIPT.splitlines()
                    if x.strip().startswith('>"%DICTY_UPDATE_RESULT%"'))
        with tempfile.TemporaryDirectory() as folder:
            script, path = os.path.join(folder, "t.bat"), os.path.join(folder, "Зоя (x86).txt")
            with open(script, "w", encoding="ascii") as f:
                f.write(f"@echo off\nset INSTALL_EXIT=2\nif 1==1 (\n    {line}\n)\n")
            subprocess.run(["cmd.exe", "/c", script], env=dict(os.environ, DICTY_UPDATE_RESULT=path), check=True)
            with open(path) as f:
                self.assertEqual(f.read().strip(), "2")


if __name__ == "__main__":
    unittest.main()
