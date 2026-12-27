import unittest
from unittest.mock import MagicMock, patch

import _bootstrap  # noqa: F401

import transcribe_service


class WhisperDeviceTests(unittest.TestCase):
    def device(self, has_cublas):
        ctranslate2 = MagicMock()
        ctranslate2.get_cuda_device_count.return_value = 1
        with patch.dict("sys.modules", {"ctranslate2": ctranslate2}), \
                patch.object(transcribe_service, "setup_nvidia_cuda_dlls"), \
                patch.object(transcribe_service, "is_nvidia_gpu_available", return_value=True), \
                patch.object(transcribe_service, "is_cublas_available", return_value=has_cublas):
            return transcribe_service.get_whisper_device_and_compute_type()

    def test_uses_the_cpu_when_the_cuda_library_is_missing(self):
        self.assertEqual(self.device(has_cublas=False), ("cpu", "int8"))

    def test_uses_the_graphics_card_when_its_library_is_there(self):
        self.assertEqual(self.device(has_cublas=True), ("cuda", "float16"))

    def test_missing_library_is_noticed_on_windows(self):
        with patch("sys.platform", "win32"), \
                patch("ctypes.WinDLL", side_effect=OSError("not found"), create=True):
            self.assertFalse(transcribe_service.is_cublas_available())


if __name__ == "__main__":
    unittest.main()
