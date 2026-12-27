"""
tests/test_transcribe_file.py
=============================
POST /transcribe/file converts what the Windows app uploads, and says so when a
file or the speech engine fails instead of returning an empty success.
"""
import _bootstrap  # noqa: F401
import asyncio
import io
import os
import tempfile
import unittest
import wave
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

import transcribe_service as ts
from services.audio import decode_to_wav
from services.paths import INPUT_DIR

try:
    import av
except ImportError:  # Only a requirement on Windows
    av = None


def _wav(seconds=1.0, rate=44100, channels=2) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        wav.setnchannels(channels)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(b"\x00\x10" * int(seconds * rate) * channels)
    return buffer.getvalue()


@unittest.skipIf(av is None, "PyAV is not installed")
class TestDecodeToWav(unittest.TestCase):
    def test_result_is_16_khz_mono_of_the_same_length(self):
        with tempfile.TemporaryDirectory() as folder:
            source, target = os.path.join(folder, "in.tmp"), os.path.join(folder, "out.wav")
            with open(source, "wb") as f:
                f.write(_wav(seconds=1.5))
            decode_to_wav(source, target)
            with wave.open(target) as wav:
                self.assertEqual((wav.getnchannels(), wav.getsampwidth(), wav.getframerate()), (1, 2, 16000))
                self.assertAlmostEqual(wav.getnframes() / 16000, 1.5, places=2)

    def test_video_without_sound_is_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            source, target = os.path.join(folder, "in.mp4"), os.path.join(folder, "out.wav")
            with av.open(source, "w") as video:
                stream = video.add_stream("mpeg4", rate=5)
                stream.width = stream.height = 32
                stream.pix_fmt = "yuv420p"
                for packet in stream.encode(av.VideoFrame(32, 32, "yuv420p")):
                    video.mux(packet)
                for packet in stream.encode():
                    video.mux(packet)
            with self.assertRaisesRegex(ValueError, "no sound"):
                decode_to_wav(source, target)

    def test_faster_whisper_can_open_audio_with_the_installed_av(self):
        try:
            from faster_whisper.audio import decode_audio
        except ImportError:
            self.skipTest("faster-whisper is not installed")
        self.assertEqual(len(decode_audio(io.BytesIO(_wav()))), 16000)


class TestTranscribeFileEndpoint(unittest.TestCase):
    def setUp(self):
        from dicty_engine import app

        self.client = TestClient(app)

    def _post(self, content):
        return self.client.post(
            "/transcribe/file", files={"file": ("talk.mp3", content)}, data={"incognito_mode": "true"}
        ).json()

    def test_failure_of_the_speech_engine_is_reported(self):
        async def fail(*args, **kwargs):
            ts.TranscribeService.last_error = "The speech engine failed: broken"
            return ""

        with patch("routers.transcribe.transcriber.transcribe", side_effect=fail):
            result = self._post(_wav())
        self.assertEqual(result, {"status": "error", "message": "The speech engine failed: broken"})

    def test_silence_is_not_an_error(self):
        ts.TranscribeService.last_error = ""
        with patch("routers.transcribe.transcriber.transcribe", new=AsyncMock(return_value="")):
            self.assertEqual(self._post(_wav())["status"], "success")

    @unittest.skipIf(av is None, "PyAV is not installed")
    def test_unreadable_file_is_reported_and_removed(self):
        result = self._post(b"this is not audio")
        self.assertEqual(result["status"], "error")
        self.assertFalse([name for name in os.listdir(INPUT_DIR) if name.startswith("pro_upload_")])


class TestLastError(unittest.TestCase):
    def test_set_when_every_engine_fails_and_cleared_by_the_next_run(self):
        svc = ts.TranscribeService()
        svc.whisper_cpp_path = __file__  # exists() == True
        with tempfile.NamedTemporaryFile(suffix=".bin") as model, \
             tempfile.NamedTemporaryFile(suffix=".wav") as audio, \
             patch("model_manager.ModelManager.get_active_model", return_value="small"), \
             patch("model_manager.ModelManager.get_model_file_path", return_value=model.name), \
             patch.object(ts, "get_stt_key", return_value=""), \
             patch.object(svc, "transcribe_faster_whisper", side_effect=RuntimeError("broken")), \
             patch.object(svc, "transcribe_local_python", side_effect=RuntimeError("broken")), \
             patch.object(svc, "transcribe_whisper_cpp", side_effect=RuntimeError("broken")) as cpp:
            self.assertEqual(asyncio.run(svc.transcribe(audio.name)), "")
            self.assertIn("broken", ts.TranscribeService.last_error)
            cpp.side_effect = None
            cpp.return_value = "hello"
            self.assertEqual(asyncio.run(svc.transcribe(audio.name)).strip().lower().rstrip("."), "hello")
            self.assertEqual(ts.TranscribeService.last_error, "")


if __name__ == "__main__":
    unittest.main()
