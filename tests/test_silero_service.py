import _bootstrap  # noqa: F401
import unittest
import os
import wave
import io
import json
import sys
from unittest import mock
import silero_service
from silero_service import SileroService, SILERO_VOICES_CONFIG, SILERO_LANG_CONFIG

class TestSileroService(unittest.TestCase):
    def setUp(self):
        self.service = SileroService()

    def test_silero_catalog(self):
        voices = self.service.get_catalog_voices()
        self.assertTrue(len(voices) >= 10, f"Expected at least 10 voices, got {len(voices)}")
        ru_voices = [v for v in voices if v["lang"] == "ru"]
        de_voices = [v for v in voices if v["lang"] == "de"]
        self.assertTrue(len(ru_voices) >= 5, "Expected Russian voices in catalog")
        self.assertTrue(len(de_voices) >= 5, "Expected German voices in catalog")

    def test_silero_russian_synthesis(self):
        if not self.service.is_voice_installed("silero:ru_xenia"):
            self.skipTest("Silero ru model not downloaded, skipping audio synthesis test.")
        text = "Привет! Это проверка синтеза речи от Dicty через модель Silero."
        wav_bytes = self.service.synthesize(text=text, voice="silero:ru_xenia")
        self.assertTrue(len(wav_bytes) > 10000, "WAV bytes should be non-empty")
        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            self.assertEqual(wf.getnchannels(), 1)
            self.assertEqual(wf.getsampwidth(), 2)
            self.assertEqual(wf.getframerate(), 48000)

    def test_silero_german_synthesis(self):
        if not self.service.is_voice_installed("silero:de_karlsson"):
            self.skipTest("Silero de model not downloaded, skipping audio synthesis test.")
        text = "Hallo! Das ist ein Test der Sprachsynthese mit Dicty über das Silero-Modell."
        wav_bytes = self.service.synthesize(text=text, voice="silero:de_karlsson")
        self.assertTrue(len(wav_bytes) > 10000, "WAV bytes should be non-empty")
        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            self.assertEqual(wf.getnchannels(), 1)
            self.assertEqual(wf.getsampwidth(), 2)
            self.assertEqual(wf.getframerate(), 48000)

    def test_russian_text_normalization(self):
        from silero_service import normalize_text_for_silero
        raw = "В 1927 году в зоопарке было около 60 гектаров. Dicty работает на 100%!"
        norm = normalize_text_for_silero(raw, "ru")
        self.assertIn("тысяча девятьсот двадцать седьмом году", norm)
        self.assertIn("шестидесяти гектаров", norm)
        self.assertIn("Дикти", norm)
        self.assertIn("сто процентов", norm)

    def test_silero_user_sentence_synthesis(self):
        if not self.service.is_voice_installed("silero:ru_xenia"):
            self.skipTest("Silero ru model not downloaded, skipping audio synthesis test.")
        text = "Например, в Ростове-на-Дону работает знаменитый городской зоопарк, чья история началась в 1927 году. До него легко добраться из любой точки города. Сегодня Ростовский зоопарк — один из крупнейших зоопарков России и Европы. Его территория — около 60 гектаров."
        wav_bytes = self.service.synthesize(text=text, voice="silero:ru_xenia")
        self.assertTrue(len(wav_bytes) > 50000, "WAV bytes should be non-empty for full paragraph")
        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            self.assertEqual(wf.getnchannels(), 1)
            self.assertEqual(wf.getsampwidth(), 2)
            self.assertEqual(wf.getframerate(), 48000)
            duration = wf.getnframes() / float(wf.getframerate())
            # Paragraph with numbers normalized is ~16-17s
            self.assertGreater(duration, 14.0, f"Expected duration > 14s, got {duration:.2f}s")

class TestTorchWheelSelection(unittest.TestCase):
    """The speech engine is downloaded from PyPI and has to fit the platform."""

    def pick(self, system: str, machine: str) -> str:
        tag = f"cp{sys.version_info.major}{sys.version_info.minor}"
        tag = f"{tag}-{tag}{getattr(sys, 'abiflags', '')}"
        names = [
            f"torch-2.9.1-{tag}-manylinux_2_28_x86_64.whl",
            f"torch-2.9.1-{tag}-win_arm64.whl",
            f"torch-2.9.1-{tag}-win_amd64.whl",
            f"torch-2.9.1-{tag}-macosx_11_0_arm64.whl",
        ]
        files = [{"filename": name, "url": f"https://example.com/{name}"} for name in names]
        response = mock.MagicMock()
        response.__enter__.return_value.read.return_value = json.dumps(
            {"releases": {"2.9.1": files}}
        ).encode("utf-8")
        with mock.patch.object(silero_service, "open_url_safe", return_value=response), \
                mock.patch.object(silero_service.sys, "platform", system), \
                mock.patch.object(silero_service.platform, "machine", return_value=machine):
            return silero_service.get_torch_wheel_info()["filename"]

    def test_windows_gets_a_windows_wheel(self):
        self.assertTrue(self.pick("win32", "AMD64").endswith("-win_amd64.whl"))
        self.assertTrue(self.pick("win32", "ARM64").endswith("-win_arm64.whl"))

    def test_mac_gets_a_mac_wheel(self):
        self.assertTrue(self.pick("darwin", "arm64").endswith("-macosx_11_0_arm64.whl"))

    def test_no_wheel_for_this_platform_is_an_error(self):
        with self.assertRaises(RuntimeError):
            self.pick("darwin", "x86_64")

if __name__ == "__main__":
    unittest.main()
