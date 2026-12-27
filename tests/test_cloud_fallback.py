"""
tests/test_cloud_fallback.py
============================
When the selected cloud speech model cannot run (not signed in, no API key),
dictation falls back to the local model, the engine says why, and the local
model is kept loaded so the fallback is not a cold start on every dictation.
"""
import _bootstrap  # noqa: F401
import asyncio
import os
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

import transcribe_service as ts


def _no_credentials():
    return patch.multiple(
        "transcribe_service",
        get_stt_key=lambda provider: "",
    )


class TestCloudUnavailableReason(unittest.TestCase):
    def setUp(self):
        self.jwt = patch("auth.SecureAuthManager.get_jwt_token", return_value=None)
        self.jwt.start()
        self.env = patch.dict("os.environ", {"OPENROUTER_API_KEY": ""})
        self.env.start()

    def tearDown(self):
        self.jwt.stop()
        self.env.stop()

    def test_no_key_and_not_signed_in(self):
        with _no_credentials():
            self.assertEqual(ts.cloud_unavailable_reason("deepgram/nova-3"), "no_api_key")
            self.assertEqual(ts.cloud_unavailable_reason("deepgram/nova-3", provider="dicty_cloud"), "not_logged_in")

    def test_provider_key_makes_it_available(self):
        with patch.object(ts, "get_stt_key", side_effect=lambda p: "dg-key" if p == "deepgram" else ""):
            self.assertEqual(ts.cloud_unavailable_reason("deepgram/nova-3"), "")

    def test_dicty_cloud_login_makes_it_available(self):
        with _no_credentials(), patch("auth.SecureAuthManager.get_jwt_token", return_value="jwt"):
            self.assertEqual(ts.cloud_unavailable_reason("deepgram/nova-3", provider="dicty_cloud"), "")


class TestTranscribeReportsFallback(unittest.TestCase):
    def _run(self, provider, remote_side_effect=None):
        svc = ts.TranscribeService()
        svc.whisper_cpp_path = __file__  # exists() == True
        with tempfile.NamedTemporaryFile(suffix=".bin") as fake_model, \
             tempfile.NamedTemporaryFile(suffix=".wav") as fake_wav, \
             patch("model_manager.ModelManager.get_active_model", return_value="deepgram/nova-3"), \
             patch("model_manager.ModelManager.get_model_file_path",
                   side_effect=lambda mid: fake_model.name if mid == "small" else None), \
             patch("auth.SecureAuthManager.get_jwt_token", return_value=None), \
             patch.dict("os.environ", {"OPENROUTER_API_KEY": ""}), \
             patch.object(ts, "_warm_local_fallback_server") as warm, \
             patch.object(svc, "transcribe_remote", side_effect=remote_side_effect or RuntimeError("unused")) as remote, \
             patch.object(svc, "transcribe_faster_whisper", side_effect=RuntimeError("disabled in test")), \
             patch.object(svc, "transcribe_whisper_cpp", return_value="hello world"):
            with _no_credentials():
                out = asyncio.run(svc.transcribe(fake_wav.name, provider=provider))
        return out, remote, warm

    def test_not_signed_in_falls_back_reports_and_warms_local_model(self):
        out, remote, warm = self._run(provider="dicty_cloud")
        self.assertEqual(out, "hello world")
        remote.assert_not_called()  # no pointless request that is sure to fail
        info = ts.TranscribeService.last_cloud_fallback
        self.assertEqual(info["model"], "deepgram/nova-3")
        self.assertEqual(info["reason"], "not_logged_in")
        self.assertEqual(info["provider"], "deepgram")
        self.assertEqual(info["local_model"], "small")
        warm.assert_called_once()

    def test_no_api_key(self):
        self._run(provider="openrouter")
        self.assertEqual(ts.TranscribeService.last_cloud_fallback["reason"], "no_api_key")

    def test_cloud_error_is_reported_without_warming(self):
        with patch.object(ts, "get_stt_key", side_effect=lambda p: "dg-key" if p == "deepgram" else ""):
            svc = ts.TranscribeService()
            svc.whisper_cpp_path = __file__
            with tempfile.NamedTemporaryFile(suffix=".bin") as fake_model, \
                 tempfile.NamedTemporaryFile(suffix=".wav") as fake_wav, \
                 patch("model_manager.ModelManager.get_active_model", return_value="deepgram/nova-3"), \
                 patch("model_manager.ModelManager.get_model_file_path",
                       side_effect=lambda mid: fake_model.name if mid == "small" else None), \
                 patch.object(ts, "_warm_local_fallback_server") as warm, \
                 patch.object(svc, "transcribe_remote", side_effect=RuntimeError("503 upstream")), \
                 patch.object(svc, "transcribe_faster_whisper", side_effect=RuntimeError("disabled in test")), \
                 patch.object(svc, "transcribe_whisper_cpp", return_value="hello world"):
                asyncio.run(svc.transcribe(fake_wav.name, provider="openrouter"))
        self.assertEqual(ts.TranscribeService.last_cloud_fallback["reason"], "cloud_error")
        warm.assert_not_called()

    def test_local_model_reports_nothing(self):
        svc = ts.TranscribeService()
        svc.whisper_cpp_path = __file__
        with tempfile.NamedTemporaryFile(suffix=".bin") as fake_model, \
             tempfile.NamedTemporaryFile(suffix=".wav") as fake_wav, \
             patch("model_manager.ModelManager.get_active_model", return_value="small"), \
             patch("model_manager.ModelManager.get_model_file_path",
                   side_effect=lambda mid: fake_model.name if mid == "small" else None), \
             patch.object(svc, "transcribe_faster_whisper", side_effect=RuntimeError("disabled in test")), \
             patch.object(svc, "transcribe_whisper_cpp", return_value="hello world"):
            asyncio.run(svc.transcribe(fake_wav.name))
        self.assertIsNone(ts.TranscribeService.last_cloud_fallback)


class TestSelectedModelInFasterWhisperFormat(unittest.TestCase):
    """The selected model has no whisper.cpp file, but another model has one."""

    def _model_used(self, platform, cached):
        svc = ts.TranscribeService()
        svc.whisper_cpp_path = __file__
        svc.whisper_model_path = None
        with tempfile.NamedTemporaryFile(suffix=".bin") as fake_model, \
             tempfile.NamedTemporaryFile(suffix=".wav") as fake_wav, \
             patch.object(ts.sys, "platform", platform), \
             patch("importlib.util.find_spec", return_value=object()), \
             patch("model_manager.ModelManager._is_hf_cached", return_value=cached), \
             patch("model_manager.ModelManager.get_model_file_path",
                   side_effect=lambda mid: fake_model.name if mid == "small" else None), \
             patch.object(svc, "transcribe_whisper_cpp", return_value="hello world"), \
             patch.object(svc, "transcribe_faster_whisper", return_value="hello world") as faster:
            asyncio.run(svc.transcribe(fake_wav.name, model_name="large-v3-turbo"))
        return (faster.call_args.kwargs["model_name"] or "large-v3-turbo") if faster.called else "small"

    def test_windows_uses_the_selected_model(self):
        self.assertEqual(self._model_used("win32", cached=True), "large-v3-turbo")

    def test_windows_falls_back_when_the_selected_model_is_missing(self):
        self.assertEqual(self._model_used("win32", cached=False), "small")

    def test_english_uses_an_installed_model(self):
        for installed, selected, language, expected in (
            ({"small"}, "small", "en", "small"),
            ({"small", "small.en"}, "small", "en", "small.en"),
            (set(), "small", "en", "small.en"),
            ({"base"}, "base", "en", "base"),
            ({"base.en"}, "base.en", "auto", "base.en"),
            ({"base", "base.en"}, "base.en", "auto", "base"),
        ):
            with patch("model_manager.ModelManager._is_hf_cached", side_effect=lambda mid: mid in installed):
                self.assertEqual(ts.resolve_faster_whisper_model_name(selected, language), expected)

    def test_other_systems_are_unchanged(self):
        self.assertEqual(self._model_used("darwin", cached=True), "small")


class TestWhisperServerUsesFallbackModel(unittest.TestCase):
    def test_server_loads_fallback_model_when_cloud_cannot_run(self):
        from services import whisper_server
        with tempfile.NamedTemporaryFile(suffix=".bin") as fake_model, \
             patch("model_manager.ModelManager.get_active_model", return_value="deepgram/nova-3"), \
             patch("model_manager.ModelManager.get_model_file_path",
                   side_effect=lambda mid: fake_model.name if mid == "small" else None), \
             patch("transcribe_service.TranscribeService._ensure_whisper_cpp_binary", return_value=__file__), \
             patch("os.path.exists", return_value=True), \
             patch.object(ts, "cloud_unavailable_reason", return_value="no_api_key"):
            cmd = whisper_server.get_whisper_server_cmd()
        self.assertIsNotNone(cmd)
        self.assertIn(fake_model.name, cmd)

    def test_no_local_server_when_cloud_can_run(self):
        from services import whisper_server
        with patch("model_manager.ModelManager.get_active_model", return_value="deepgram/nova-3"), \
             patch("transcribe_service.TranscribeService._ensure_whisper_cpp_binary", return_value=__file__), \
             patch.object(ts, "cloud_unavailable_reason", return_value=""):
            self.assertIsNone(whisper_server.get_whisper_server_cmd())

    def _server_command(self, system, cached):
        """The server command when "turbo" is selected and only "small" is there as a file."""
        from services import whisper_server
        with tempfile.TemporaryDirectory() as models:
            with open(os.path.join(models, "ggml-small.bin"), "wb") as model:
                model.truncate(2_000_000)  # smaller files count as broken
            with patch("model_manager.MODELS_DIR", models), \
                 patch("platform.system", return_value=system), \
                 patch("importlib.util.find_spec", return_value=object()), \
                 patch("model_manager.ModelManager.get_active_model", return_value="large-v3-turbo"), \
                 patch("model_manager.ModelManager._is_hf_cached", return_value=cached), \
                 patch("transcribe_service.TranscribeService._ensure_whisper_cpp_binary", return_value=__file__):
                return whisper_server.get_whisper_server_cmd()

    def test_windows_starts_no_server_beside_faster_whisper(self):
        self.assertIsNone(self._server_command("Windows", cached=True))

    def test_server_starts_when_faster_whisper_lacks_the_model(self):
        self.assertIsNotNone(self._server_command("Windows", cached=False))

    def test_other_systems_keep_the_server(self):
        self.assertIsNotNone(self._server_command("Darwin", cached=True))


class TestSelectingUnavailableCloudModel(unittest.TestCase):
    def setUp(self):
        import dicty_engine
        from engine_auth import get_token
        self.client = TestClient(dicty_engine.app)
        self.headers = {"X-Dicty-Token": get_token()}

    def test_response_says_why_and_keeps_local_model_loaded(self):
        with patch("model_manager.ModelManager.set_active_model"), \
             patch("routers.models.stop_whisper_server") as stop, \
             patch("routers.models.start_whisper_server") as start, \
             patch("services.whisper_server.keep_model_loaded", True), \
             patch.object(ts, "cloud_unavailable_reason", return_value="no_api_key"), \
             patch("dotenv.load_dotenv"):
            res = self.client.post("/models/active/deepgram/nova-3", headers=self.headers)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["cloud_unavailable"], "no_api_key")
        stop.assert_called_once()
        start.assert_called_once()

    def test_available_cloud_model_stops_local_server(self):
        with patch("model_manager.ModelManager.set_active_model"), \
             patch("routers.models.stop_whisper_server") as stop, \
             patch("routers.models.start_whisper_server") as start, \
             patch.object(ts, "cloud_unavailable_reason", return_value=""), \
             patch("dotenv.load_dotenv"):
            res = self.client.post("/models/active/deepgram/nova-3", headers=self.headers)
        self.assertEqual(res.json()["cloud_unavailable"], "")
        stop.assert_called_once()
        start.assert_not_called()


if __name__ == "__main__":
    unittest.main()
