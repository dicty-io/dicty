"""The check that keeps programs out of the Windows package that cannot start on every PC."""
import _bootstrap  # noqa: F401
import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts", "windows", "packed_programs.py")
spec = importlib.util.spec_from_file_location("packed_programs", SCRIPT)
packed_programs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(packed_programs)


class TestMissingLibraries(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        os.mkdir(os.path.join(folder.name, "System32"))
        # The runtime is there, as on a PC where another program installed it.
        for name in ("kernel32.dll", "msvcp140.dll", "vcruntime140_1.dll", "vcomp140.dll"):
            open(os.path.join(folder.name, "System32", name), "wb").close()
        windows = patch.dict(os.environ, {"SystemRoot": folder.name})
        windows.start()
        self.addCleanup(windows.stop)

    def missing(self, *imports, packed=()):
        with patch.object(packed_programs, "imported_libraries", return_value=list(imports)):
            return packed_programs.missing_libraries("program.exe", packed)

    def test_windows_libraries_are_fine(self):
        self.assertEqual(self.missing("KERNEL32.dll", "api-ms-win-crt-heap-l1-1-0.dll"), [])

    def test_a_library_that_was_not_packed_is_found(self):
        self.assertEqual(self.missing("KERNEL32.dll", "ggml.dll", "whisper.dll", packed=["Whisper.dll"]), ["ggml.dll"])

    def test_the_microsoft_runtime_does_not_count_as_windows(self):
        self.assertEqual(self.missing("MSVCP140.dll", "VCRUNTIME140_1.dll", "VCOMP140.DLL"),
                         ["MSVCP140.dll", "VCOMP140.DLL", "VCRUNTIME140_1.dll"])


@unittest.skipUnless(sys.platform == "win32", "Windows only")
class TestErrorBoxes(unittest.TestCase):
    def test_a_started_program_inherits_the_setting(self):
        from services.lifecycle import silence_error_boxes
        import ctypes
        before = ctypes.windll.kernel32.GetErrorMode()
        self.addCleanup(ctypes.windll.kernel32.SetErrorMode, before)
        silence_error_boxes()
        code = "import ctypes; print(ctypes.windll.kernel32.GetErrorMode() & 0x8001)"
        mode = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True).stdout
        self.assertEqual(int(mode), 0x8001)


if __name__ == "__main__":
    unittest.main()
