import types
import unittest
from unittest.mock import MagicMock, patch

import numpy  # noqa: F401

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

    def test_libraries_are_not_loaded_without_a_graphics_card(self):
        with patch("sys.platform", "win32"), \
                patch.object(transcribe_service, "is_nvidia_gpu_available", return_value=False), \
                patch("ctypes.CDLL") as load, patch("ctypes.WinDLL", create=True) as load_by_name:
            transcribe_service.setup_nvidia_cuda_dlls()
            self.assertEqual(transcribe_service.get_whisper_device_and_compute_type(), ("cpu", "int8"))
        load.assert_not_called()
        load_by_name.assert_not_called()

    def test_missing_library_is_noticed_on_windows(self):
        with patch("sys.platform", "win32"), \
                patch("ctypes.WinDLL", side_effect=OSError("not found"), create=True):
            self.assertFalse(transcribe_service.is_cublas_available())

class CudaFallbackTests(unittest.TestCase):
    """The card is found, but loading a model or running it there fails."""

    def setUp(self):
        self.loads = []       # devices, in the order models were loaded
        self.runs = []        # (device, is the user's recording)
        self.fail_load = False
        self.good_cuda_runs = 0
        self.cpu_error = None
        self.download_errors = 0
        test = self

        class Model:
            def __init__(self, size, device, compute_type, cpu_threads):
                test.loads.append(device)
                if size == "missing-org/model":
                    raise OSError("Cannot find the model on the disk")
                if test.download_errors:
                    test.download_errors -= 1
                    raise OSError("Connection reset")
                if device == "cpu" and test.cpu_error:
                    raise test.cpu_error
                if device == "cuda" and test.fail_load:
                    raise RuntimeError("CUDA driver version is insufficient")
                self.model = types.SimpleNamespace(device=device)

            def transcribe(self, audio, **kwargs):
                test.runs.append((self.model.device, isinstance(audio, str)))

                def segments():
                    if self.model.device == "cuda":
                        if test.good_cuda_runs <= 0:
                            raise RuntimeError("CUDA failed with error out of memory")
                        test.good_cuda_runs -= 1
                    yield types.SimpleNamespace(start=0, end=1, text=" Hello.")
                return segments(), None

        for p in (
            patch.dict("sys.modules", {"faster_whisper": types.SimpleNamespace(WhisperModel=Model)}),
            patch.object(transcribe_service, "_faster_whisper_cache", {}),
            patch.object(transcribe_service, "_abandoned_models", []),
            patch.object(transcribe_service, "_cuda_failed", False),
            patch.object(transcribe_service, "setup_nvidia_cuda_dlls"),
            patch.object(transcribe_service, "is_cublas_available", return_value=True),
            patch.object(transcribe_service, "is_nvidia_gpu_available", return_value=True),
        ):
            p.start()
            self.addCleanup(p.stop)
        self.service = transcribe_service.TranscribeService()

    def transcribe(self, model="tiny"):
        return self.service.transcribe_faster_whisper("a.wav", model_name=model)

    def assert_stays_on_the_cpu(self):
        self.assertEqual(self.service.last_device, "cpu")
        self.assertEqual(self.transcribe("small"), "Hello.")
        self.assertEqual(self.loads.count("cuda"), 1)

    def test_loading_fails(self):
        self.fail_load = True
        self.assertEqual(self.transcribe(), "Hello.")
        self.assert_stays_on_the_cpu()

    def test_missing_model_does_not_count_against_the_card(self):
        self.good_cuda_runs = 9
        with self.assertRaises(OSError):
            transcribe_service.load_faster_whisper("missing-org/model")
        self.assertEqual(self.transcribe(), "Hello.")
        self.assertEqual(self.service.last_device, "cuda")

    def test_download_error_does_not_count_against_the_card(self):
        self.good_cuda_runs = 9
        self.download_errors = 1
        self.assertEqual(self.transcribe(), "Hello.")
        self.assertEqual(self.service.last_device, "cpu")
        self.assertEqual(self.transcribe("small"), "Hello.")
        self.assertEqual(self.service.last_device, "cuda")

    def test_failed_card_is_not_tried_again_without_a_cpu_model(self):
        self.good_cuda_runs = 1
        self.cpu_error = RuntimeError("no memory for the model")
        with self.assertRaisesRegex(RuntimeError, "no memory"):
            self.transcribe()
        self.assertEqual(self.runs.count(("cuda", True)), 1)

    def test_prewarm_loads_the_english_model_that_was_downloaded(self):
        for model, loaded in (("base.en", "base.en"), ("base", "base")):
            with patch.object(transcribe_service, "load_faster_whisper", side_effect=RuntimeError("stop")) as load:
                transcribe_service.prewarm_faster_whisper(model)
            load.assert_called_once_with(loaded)

    def test_first_run_fails_before_the_recording_is_used(self):
        self.assertEqual(self.transcribe(), "Hello.")
        self.assertNotIn(("cuda", True), self.runs)
        self.assert_stays_on_the_cpu()

    def test_later_run_fails(self):
        self.good_cuda_runs = 2
        self.assertEqual(self.transcribe(), "Hello.")
        self.assertEqual(self.service.last_device, "cuda")
        self.assertEqual(self.transcribe(), "Hello.")
        self.assertEqual(self.runs.count(("cuda", True)), 2)
        self.assert_stays_on_the_cpu()


if __name__ == "__main__":
    unittest.main()
