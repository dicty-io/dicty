import _bootstrap  # noqa: F401
import asyncio
import hashlib
import os
import tempfile
import types
import unittest
import wave
from unittest.mock import MagicMock, patch

import numpy as np

import gigaam
import local_streaming
import transcribe_service
from model_manager import ModelManager
from services import whisper_server

WIN = patch("sys.platform", "win32")


def result(*tokens):
    return types.SimpleNamespace(text="".join(t for t, _ in tokens).strip(),
                                 tokens=[t for t, _ in tokens], timestamps=[s for _, s in tokens])


class SentenceTests(unittest.TestCase):
    def test_splits_after_each_sentence_with_times(self):
        lines = gigaam._sentences(result((" При", 0.4), ("вет", 0.6), (".", 0.8), (" Как", 1.2), (" дела", 1.5), ("?", 1.8)), 10.0, 12.5)
        self.assertEqual(lines, [(10.4, 10.8, "Привет."), (11.2, 11.8, "Как дела?")])

    def test_a_dot_inside_a_word_is_no_end(self):
        lines = gigaam._sentences(result((" v", 0.1), ("2", 0.2), (".", 0.3), ("5", 0.4), (" готова", 0.6)), 0.0, 1.0)
        self.assertEqual([line.text for line in lines], ["v2.5 готова"])

    def test_nothing_recognised(self):
        self.assertEqual(gigaam._sentences(result(), 0.0, 1.0), [])


class SpeechPartTests(unittest.TestCase):
    def parts(self, *spans):
        sr = gigaam.SAMPLE_RATE
        with patch("faster_whisper.vad.get_speech_timestamps",
                   return_value=[{"start": int(a * sr), "end": int(b * sr)} for a, b in spans]):
            return [(a / sr, b / sr) for a, b in gigaam._speech_parts(np.zeros(sr))]

    def setUp(self):
        try:
            import faster_whisper  # noqa: F401
        except ImportError:
            self.skipTest("faster-whisper is not installed")

    def test_joins_neighbours_up_to_the_limit(self):
        self.assertEqual(self.parts((0, 10), (11, 20), (21, 30)), [(0, 20), (21, 30)])

    def test_silence_never_reaches_the_model(self):
        model = MagicMock()
        with patch.object(gigaam, "_model", model):
            self.assertEqual(gigaam.transcribe(np.zeros(gigaam.SAMPLE_RATE * 2, dtype=np.float32)), [])
        model.recognize.assert_not_called()


class DownloadTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = folder.name
        self.data = {"config.json": b"{}", "model.onnx": b"x" * 1000}
        files = {n: (len(d), hashlib.sha256(d).hexdigest()) for n, d in self.data.items()}
        for p in (patch.object(gigaam, "FILES", files), patch("httpx.stream", self.stream),
                  patch("model_manager.MODELS_DIR", self.dir), patch("model_manager.SETTINGS_FILE", os.path.join(self.dir, "settings.json")),
                  patch("transcribe_service.prewarm_faster_whisper"), patch.object(ModelManager, "_update_env_model_path"), WIN):
            p.start()
            self.addCleanup(p.stop)
        self.manager = ModelManager()

    def stream(self, _method, url, **_):
        response = MagicMock()
        response.iter_bytes.return_value = [self.data[url.rsplit("/", 1)[1]]]
        context = MagicMock()
        context.__enter__.return_value = response
        context.__exit__.return_value = False
        return context

    def files(self):
        return sorted(os.listdir(gigaam.model_dir(self.dir)))

    def download(self):
        done = []
        self.manager.downloading.add(gigaam.MODEL_ID)
        self.manager._download_worker({"id": gigaam.MODEL_ID, "url": ""}, "q5_0", None, lambda _, ok: done.append(ok))
        return done

    def test_download_then_delete(self):
        self.assertFalse(self.manager.is_model_downloaded(gigaam.MODEL_ID))
        self.assertEqual(self.download(), [True])
        self.assertEqual(self.files(), ["config.json", "model.onnx"])
        self.assertTrue(self.manager.is_model_downloaded(gigaam.MODEL_ID))
        self.assertEqual(self.manager.download_progress[gigaam.MODEL_ID], 100.0)
        self.assertTrue(self.manager.delete_model(gigaam.MODEL_ID))
        self.assertFalse(self.manager.is_model_downloaded(gigaam.MODEL_ID))

    def test_damaged_file_is_not_kept(self):
        self.data["model.onnx"] = b"y" * 1000
        self.assertEqual(self.download(), [False])
        self.assertEqual(self.files(), ["config.json"])
        self.assertEqual(self.manager.download_progress[gigaam.MODEL_ID], -1.0)

    def test_cancel(self):
        self.manager.cancelled_downloads.add(gigaam.MODEL_ID)
        self.assertEqual(self.download(), [False])
        self.assertEqual(self.files(), [])
        self.assertEqual(self.manager.cancelled_downloads, set())


class CatalogTests(unittest.TestCase):
    def ids(self):
        return [m["id"] for m in ModelManager().get_available_models()]

    def test_only_on_windows(self):
        with WIN:
            self.assertIn(gigaam.MODEL_ID, self.ids())
        with patch("sys.platform", "darwin"):
            self.assertNotIn(gigaam.MODEL_ID, self.ids())


class EngineChoiceTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = os.path.join(folder.name, "a.wav")
        with wave.open(self.path, "wb") as w:
            w.setparams((1, 2, 16000, 0, "NONE", ""))
            w.writeframes(b"\0" * 3200)
        self.installed = ["small"]
        self.lines = [gigaam.Line(1.0, 2.4, "Привет, дикти."), gigaam.Line(61.0, 62.0, "Пока.")]
        self.gigaam = MagicMock(side_effect=lambda *_: self.lines)
        self.whisper = MagicMock(return_value="whisper")
        for p in (WIN, patch.object(gigaam, "load"), patch.object(gigaam, "transcribe", self.gigaam),
                  patch.object(gigaam, "read_audio"),
                  patch.object(transcribe_service.TranscribeService, "transcribe_faster_whisper", self.whisper),
                  patch("importlib.util.find_spec", lambda name: name == "faster_whisper"),
                  patch.object(ModelManager, "_is_hf_cached", lambda _, m: m in self.installed),
                  patch.object(ModelManager, "get_model_file_path", lambda *_: None)):
            p.start()
            self.addCleanup(p.stop)
        self.service = transcribe_service.TranscribeService()

    def run_it(self, **kwargs):
        return asyncio.run(self.service.transcribe(self.path, model_name=gigaam.MODEL_ID, **kwargs))

    def test_gigaam_with_vocabulary(self):
        text = self.run_it(vocab_data=[{"word": "дикти", "replacement": "Dicty"}])
        self.assertEqual(text, "Привет, Dicty. Пока.")
        self.assertEqual((self.service.last_model_id, self.service.last_provider), (gigaam.MODEL_ID, "GigaAM v4"))
        self.whisper.assert_not_called()

    def test_timestamps(self):
        self.assertEqual(self.run_it(with_timestamps=True), "[00:01 - 00:02] Привет, дикти.\n[01:01 - 01:02] Пока.")

    def test_silence_gives_no_text_and_no_error(self):
        self.lines = []
        self.assertEqual(self.run_it(), "")
        self.assertEqual(transcribe_service.TranscribeService.last_error, "")
        self.whisper.assert_not_called()

    def test_whisper_for_what_gigaam_cannot_do(self):
        for kwargs in ({"language": "de"}, {"language": "ru", "translate_to_english": True}):
            self.assertEqual(self.run_it(**kwargs), "whisper")
            self.assertEqual(self.service.last_model_id, "small")
        self.gigaam.assert_not_called()

    def test_whisper_when_gigaam_fails(self):
        self.gigaam.side_effect = RuntimeError("broken")
        self.assertEqual(self.run_it(), "whisper")

    def test_message_when_no_whisper_model_is_installed(self):
        self.installed = []
        self.assertEqual(self.run_it(language="de"), "")
        self.assertIn("Download a Whisper model", transcribe_service.TranscribeService.last_error)
        self.whisper.assert_not_called()

    def test_loads_only_the_selected_model(self):
        with patch.object(transcribe_service, "load_faster_whisper") as whisper, patch.object(ModelManager, "get_active_model", return_value=gigaam.MODEL_ID):
            transcribe_service.prewarm_faster_whisper()
            self.assertIsNone(whisper_server.get_whisper_server_cmd())
        gigaam.load.assert_called_once()
        whisper.assert_not_called()


class LiveTests(unittest.TestCase):
    def test_session_only_when_loaded_and_for_its_languages(self):
        create = lambda language: local_streaming.create_session(gigaam.MODEL_ID, 16000, language=language, prompt="")
        with patch.object(gigaam, "_model", None):
            self.assertIsNone(create("auto"))
        with patch.object(gigaam, "_model", object()):
            self.assertIsNone(create("de"))
            self.assertEqual(create("auto").label, "GigaAM v4")

    def test_text_is_ready_at_the_stop(self):
        with patch.object(gigaam, "_model", object()), patch.object(gigaam, "transcribe", return_value=[gigaam.Line(0, 1, "Готово.")]) as run:
            async def main():
                session = local_streaming.create_session(gigaam.MODEL_ID, 16000, language="auto", prompt="")
                tone = 0.2 * np.sin(np.arange(32000) * 0.1)
                session.feed(np.concatenate([tone, np.zeros(8000)]).astype(np.float32))
                session._worker.submit(lambda: None).result(timeout=5)
                self.assertEqual(run.call_count, 1)
                return await session.finalize(timeout=5)
            self.assertEqual(asyncio.run(main()), "Готово.")
            self.assertEqual(run.call_count, 1)


if __name__ == "__main__":
    unittest.main()
