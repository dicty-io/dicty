"""
tests/test_download_integrity.py
================================
The updater and add-on downloads must use verified TLS and only keep files
whose SHA-256 matches the published value.
"""
import _bootstrap  # noqa: F401
import hashlib
import io
import json
import os
import ssl
import tempfile
import unittest
from unittest.mock import MagicMock, patch

import local_llm
import update_manager
from update_manager import UpdateManager

ASSET_URL = "https://github.com/dicty-io/dicty/releases/download/v9.9.9/Dicty_9.9.9.dmg"
ASSET_NAME = "Dicty_9.9.9.dmg"


def _fake_response(body: bytes):
    resp = MagicMock()
    stream = io.BytesIO(body)
    resp.read.side_effect = lambda n=-1: stream.read(n)
    resp.status = 200
    resp.getheader.return_value = str(len(body))
    resp.info.return_value = {"Content-Length": str(len(body))}
    resp.__enter__.return_value = resp
    resp.__exit__.return_value = False
    return resp


def _releases(digest):
    asset = {"name": ASSET_NAME, "browser_download_url": ASSET_URL}
    if digest is not None:
        asset["digest"] = digest
    return json.dumps([{"tag_name": "v9.9.9", "assets": [asset]}]).encode()


class TestUpdaterIntegrity(unittest.TestCase):
    def test_check_never_uses_unverified_tls(self):
        mgr = UpdateManager()
        with patch.object(ssl, "_create_unverified_context") as unverified, \
             patch("urllib.request.urlopen", return_value=_fake_response(b"[]")):
            mgr.check_for_updates("1.0.0")
        unverified.assert_not_called()

    def test_resolve_returns_published_digest(self):
        digest = "a" * 64
        with patch("urllib.request.urlopen", return_value=_fake_response(_releases(f"sha256:{digest}"))):
            self.assertEqual(UpdateManager()._resolve_trusted_asset(ASSET_URL, ASSET_NAME), digest)

    def test_resolve_rejects_asset_not_in_official_release(self):
        other = "https://github.com/someone/else/releases/download/v1/Dicty.dmg"
        with patch("urllib.request.urlopen", return_value=_fake_response(_releases("sha256:" + "a" * 64))):
            with self.assertRaises(ValueError):
                UpdateManager()._resolve_trusted_asset(other, "Dicty.dmg")

    def test_resolve_rejects_asset_without_digest(self):
        with patch("urllib.request.urlopen", return_value=_fake_response(_releases(None))):
            with self.assertRaises(ValueError):
                UpdateManager()._resolve_trusted_asset(ASSET_URL, ASSET_NAME)

    def test_update_aborts_on_checksum_mismatch(self):
        mgr = UpdateManager()
        mgr.os_type = "Darwin"
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(update_manager.tempfile, "gettempdir", return_value=tmp), \
             patch.object(mgr, "_resolve_trusted_asset", return_value="0" * 64), \
             patch("urllib.request.urlopen", return_value=_fake_response(b"tampered installer")), \
             patch.object(update_manager.subprocess, "Popen") as popen:
            mgr._run_apply_update(ASSET_URL, ASSET_NAME)
            self.assertFalse(os.path.exists(os.path.join(tmp, ASSET_NAME)))
        popen.assert_not_called()
        self.assertIn("SHA-256", mgr.last_error or "")
        self.assertLess(mgr.download_progress, 100.0)

    def test_windows_aborts_when_own_signature_unreadable(self):
        mgr = UpdateManager()
        mgr.os_type = "Windows"
        with patch.object(update_manager, "_windows_signature", return_value=None):
            self.assertIn("aborted", mgr._verify_installer_signer("C:/x/Dicty_setup.exe"))

    def test_windows_unsigned_dev_build_skips_signer_match(self):
        mgr = UpdateManager()
        mgr.os_type = "Windows"
        with patch.object(update_manager, "_windows_signature", return_value=("NotSigned", "")):
            self.assertEqual(mgr._verify_installer_signer("C:/x/Dicty_setup.exe"), "")

    def test_windows_rejects_installer_from_other_signer(self):
        mgr = UpdateManager()
        mgr.os_type = "Windows"
        sigs = {True: ("Valid", "AAAA"), False: ("Valid", "BBBB")}
        with patch.object(update_manager, "_windows_signature",
                          side_effect=lambda p: sigs[p != "C:/x/Dicty_setup.exe"]):
            self.assertIn("aborted", mgr._verify_installer_signer("C:/x/Dicty_setup.exe"))

    def test_personal_repo_is_not_trusted(self):
        self.assertNotIn("vkazmin1/dicty", update_manager.TRUSTED_RELEASE_REPOS)


class TestLocalLLMDownloadIntegrity(unittest.TestCase):
    def test_runner_download_rejects_wrong_checksum(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = os.path.join(tmp, "runner.tar.gz")
            with patch("urllib.request.urlopen", return_value=_fake_response(b"not the runner")):
                with self.assertRaises(RuntimeError):
                    local_llm._download_file("https://example.invalid/r", dest, "downloading_runner", 0, 100,
                                             expected_sha256="0" * 64)
            self.assertFalse(os.path.exists(dest))
            self.assertFalse(os.path.exists(dest + ".tmp"))

    def test_runner_download_keeps_matching_file(self):
        body = b"runner bytes"
        with tempfile.TemporaryDirectory() as tmp:
            dest = os.path.join(tmp, "runner.tar.gz")
            with patch("urllib.request.urlopen", return_value=_fake_response(body)):
                ok = local_llm._download_file("https://example.invalid/r", dest, "downloading_runner", 0, 100,
                                              expected_sha256=hashlib.sha256(body).hexdigest())
            self.assertTrue(ok)
            with open(dest, "rb") as f:
                self.assertEqual(f.read(), body)


if __name__ == "__main__":
    unittest.main()
