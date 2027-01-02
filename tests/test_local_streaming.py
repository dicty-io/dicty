import _bootstrap  # noqa: F401
import asyncio
import types
import unittest
from unittest.mock import patch

import numpy as np

import local_streaming
import transcribe_service

SR = 48000


def speech(seconds, amp=0.2):
    t = np.arange(int(seconds * SR)) / SR
    return (amp * np.sin(2 * np.pi * 220 * t)).astype(np.float32)


def silence(seconds):
    return np.random.default_rng(1).normal(0, 0.0008, int(seconds * SR)).astype(np.float32)


class Model:
    def __init__(self, probability=0.99, error=None):
        self.seconds = []
        self.languages = []
        self.probability = probability
        self.error = error

    def transcribe(self, audio, language="auto", **_):
        if self.error:
            raise self.error
        self.seconds.append(round(len(audio) / 16000 - 0.3, 1))
        self.languages.append(language)
        return [types.SimpleNamespace(text=f" part{len(self.seconds)}")], types.SimpleNamespace(language="ru", language_probability=self.probability)

    def detect_language(self, audio):
        return "ru", self.probability, []


class LocalLiveSessionTests(unittest.TestCase):
    def run_session(self, pieces, model=None, language="auto"):
        self.model = model or Model()

        async def main():
            session = local_streaming.LocalLiveSession(self.model, "turbo", "size", SR, language=language)
            audio = np.concatenate(pieces)
            for i in range(0, len(audio), 480):
                session.feed(audio[i:i + 480])
            session._worker.submit(lambda: None).result(timeout=5)
            self.before_stop = len(self.model.seconds)
            return await session.finalize(timeout=5)
        return asyncio.run(main())

    def test_text_is_ready_when_the_user_was_silent_before_the_stop(self):
        self.assertEqual(self.run_session([speech(2), silence(0.5)]), "part1")
        self.assertEqual((self.before_stop, len(self.model.seconds)), (1, 1))

    def test_key_press_before_the_stop_is_not_speech(self):
        self.run_session([speech(2), silence(0.5), speech(0.04), silence(0.05)])
        self.assertEqual(len(self.model.seconds), 1)

    def test_word_after_the_pause_is_not_lost(self):
        self.run_session([speech(2), silence(0.4), speech(0.3)])
        self.assertEqual(self.before_stop, 1)
        self.assertEqual(self.model.seconds[-1], 2.7)

    def test_all_audio_is_transcribed_once_speech_goes_on(self):
        text = self.run_session([speech(11), silence(0.4), speech(3), silence(0.1)])
        self.assertEqual(text, "part1 part2")
        self.assertAlmostEqual(sum(self.model.seconds), 14.5, delta=0.1)

    def test_long_speech_without_a_pause_is_cut_at_its_quietest_point(self):
        self.run_session([speech(20), speech(0.2, amp=0.05), speech(6)])
        self.assertAlmostEqual(self.model.seconds[0], 20.1, delta=0.1)
        self.assertAlmostEqual(sum(self.model.seconds), 26.2, delta=0.1)

    def test_language_is_found_once(self):
        self.run_session([speech(4), silence(0.5)])
        self.assertEqual(self.model.languages, ["ru"])

    def test_unsure_language_is_left_to_each_part(self):
        self.run_session([speech(4), silence(0.5)], Model(probability=0.5))
        self.assertEqual(self.model.languages, ["auto"])

    def test_silence_is_not_transcribed(self):
        self.assertIsNone(self.run_session([silence(3)]))
        self.assertEqual(self.model.seconds, [])

    def test_error_leaves_it_to_the_whole_recording(self):
        self.assertIsNone(self.run_session([speech(2), silence(0.5)], Model(error=RuntimeError("CUDA failed"))))


class CreateSessionTests(unittest.TestCase):
    def create(self, device):
        model = types.SimpleNamespace(model=types.SimpleNamespace(device=device)) if device else None
        with patch.object(transcribe_service, "loaded_faster_whisper", return_value=model):
            return local_streaming.create_session("large-v3-turbo", SR, language="auto", prompt="")

    def test_only_with_a_model_that_is_ready_on_the_graphics_card(self):
        self.assertIsNone(self.create(None))
        self.assertIsNone(self.create("cpu"))
        session = self.create("cuda")
        self.assertEqual(session.model_id, "large-v3-turbo")
        session.abort()


if __name__ == "__main__":
    unittest.main()
