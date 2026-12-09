"""
tests/test_edit_learning.py
===========================
Learning vocabulary from the user's corrections to pasted dictations.
"""
import _bootstrap  # noqa: F401
import os
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

import dicty_engine
from services import edit_learning
from services.edit_learning import LearnedCorrections, extract_corrections


class TestExtractCorrections(unittest.TestCase):
    def test_learns_misheard_terms(self):
        cases = [
            ("we deploy it to cooper netties tomorrow.", "we deploy it to Kubernetes tomorrow.",
             [("cooper netties", "Kubernetes")]),
            ("backups run with velaro every night", "backups run with Velero every night",
             [("velaro", "Velero")]),
            ("use post gres for that", "use PostgreSQL for that", [("post gres", "PostgreSQL")]),
            ("built with fast api", "built with FastAPI", [("fast api", "FastAPI")]),
            # The whole dictation is the misheard term.
            ("grafanna", "Grafana", [("grafanna", "Grafana")]),
            ("cooper netties", "Kubernetes", [("cooper netties", "Kubernetes")]),
            ("ping vasily about it", "ping Vasilii about it", [("vasily", "Vasilii")]),
            ("ping Vasily about it", "ping Vasilii about it", [("Vasily", "Vasilii")]),
            ("Vasily", "Vasilii", [("Vasily", "Vasilii")]),             # whole dictation
            ("scale the kates cluster", "scale the k8s cluster", [("kates", "k8s")]),
            ("the cluster is in kubernetes now", "the cluster is in Kubernetes now",
             [("kubernetes", "Kubernetes")]),
        ]
        for pasted, edited, expected in cases:
            with self.subTest(edited=edited):
                self.assertEqual(extract_corrections(pasted, edited), expected)

    def test_ignores_edits_that_are_not_recognition_mistakes(self):
        cases = [
            ("send it to the team", "send it to a team"),                 # grammar
            ("hello there. how are you", "hello there. How are you"),     # sentence capital
            ("i think we should ship", "I think we should ship"),         # sentence capital
            ("we need more tests", "we need more coverage"),             # meaning change
            ("the meeting is at five", "the meeting is at 5"),           # number formatting
            ("the meeting starts at twenty one", "the meeting starts at twenty-one"),
            ("send me an e mail", "send me an e-mail"),                  # separators only
            ("totally different sentence here", "Let me rewrite all of this completely"),
            ("ship it", "never mind"),                                   # short rewrite
            # Meaning changes between ordinary words are never learned.
            ("the build passed", "the build failed"),
            ("we ship on monday", "we ship on tuesday"),
            ("we ship on Monday", "we ship on Tuesday"),
            ("Passed the review", "Failed the review"),                 # sentence start
            ("Monday", "Tuesday"),                                       # whole dictation
            ("the build passed", "the build did not pass"),              # expansion
            ("add the user", "add the users"),
            ("please accept the offer", "please except the offer"),
            ("same text", "same text"),
            ("", "anything"),
        ]
        for pasted, edited in cases:
            with self.subTest(edited=edited):
                self.assertEqual(extract_corrections(pasted, edited), [])

    def test_rejects_oversized_input(self):
        big = "word " * 2000
        self.assertEqual(extract_corrections(big, big + "Kubernetes"), [])


class TestLearnedCorrections(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = LearnedCorrections(os.path.join(self.tmp.name, "learned.json"))

    def tearDown(self):
        self.tmp.cleanup()

    def test_suggests_new_correction_and_counts_repeats(self):
        pairs = [("velaro", "Velero")]
        self.assertEqual(self.store.record(pairs, [])["count"], 1)
        self.assertEqual(self.store.record(pairs, [])["count"], 2)

    def test_skips_words_already_in_vocabulary(self):
        vocab = [{"word": "Velaro", "replacement": "Velero"}]
        self.assertIsNone(self.store.record([("velaro", "Velero")], vocab))

    def test_read_error_keeps_saved_choices(self):
        self.store.forget("velaro", "Velero", never_again=True)
        with open(self.store.file_path, "rb") as f:
            before = f.read()
        with patch("builtins.open", side_effect=PermissionError("locked")):
            self.assertIsNone(self.store.record([("dicti", "Dicty")], []))
            self.assertFalse(self.store.forget("dicti", "Dicty", never_again=True))
        with open(self.store.file_path, "rb") as f:
            self.assertEqual(f.read(), before)
        self.assertIsNone(self.store.record([("velaro", "Velero")], []))

    def test_write_error_is_reported_not_raised(self):
        with patch.object(self.store, "_write", side_effect=PermissionError("read-only")):
            self.assertIsNotNone(self.store.record([("dicti", "Dicty")], []))
            self.assertFalse(self.store.forget("dicti", "Dicty", never_again=True))

    def test_corrupt_file_is_kept_aside(self):
        with open(self.store.file_path, "w") as f:
            f.write("{not json")
        self.assertIsNotNone(self.store.record([("dicti", "Dicty")], []))
        self.assertTrue(os.path.exists(self.store.file_path + ".corrupt"))

    def test_never_again_suppresses_suggestion(self):
        self.store.forget("velaro", "Velero", never_again=True)
        self.assertIsNone(self.store.record([("velaro", "Velero")], []))
        self.assertIsNotNone(self.store.record([("dicti", "Dicty")], []))


class TestLearnEndpoints(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(dicty_engine.app)
        from engine_auth import get_token
        self.headers = {"X-Dicty-Token": get_token()}
        self.tmp = tempfile.TemporaryDirectory()
        self.store_patch = patch.object(
            edit_learning, "learned_corrections",
            LearnedCorrections(os.path.join(self.tmp.name, "learned.json")),
        )
        self.store_patch.start()

    def tearDown(self):
        self.store_patch.stop()
        self.tmp.cleanup()

    def test_learn_then_accept_adds_vocabulary(self):
        res = self.client.post("/vocabulary/learn", headers=self.headers, json={
            "pasted": "check the grafanna dashboard", "edited": "check the Grafana dashboard",
        })
        self.assertEqual(res.status_code, 200)
        suggestion = res.json()["suggestion"]
        self.assertEqual(suggestion["heard"], "grafanna")
        self.assertEqual(suggestion["corrected"], "Grafana")

        res = self.client.post("/vocabulary/learn/accept", headers=self.headers,
                               json={"heard": "grafanna", "corrected": "Grafana"})
        self.assertEqual(res.status_code, 200)
        item_id = res.json()["item"]["id"]
        # Registered right away so the entry is removed even if an assertion fails.
        self.addCleanup(self.client.delete, f"/vocabulary/{item_id}", headers=self.headers)
        vocab = self.client.get("/vocabulary", headers=self.headers).json()["vocabulary"]
        self.assertTrue(any(v["word"] == "grafanna" and v["replacement"] == "Grafana" for v in vocab))

        # Already in the vocabulary: no new suggestion.
        res = self.client.post("/vocabulary/learn", headers=self.headers, json={
            "pasted": "open grafanna", "edited": "open Grafana",
        })
        self.assertIsNone(res.json()["suggestion"])

    def test_accept_succeeds_when_candidate_cleanup_fails(self):
        with patch.object(edit_learning.learned_corrections, "forget", side_effect=PermissionError("locked")):
            res = self.client.post("/vocabulary/learn/accept", headers=self.headers,
                                   json={"heard": "kubeflow pipe", "corrected": "Kubeflow Pipelines"})
        self.assertEqual(res.status_code, 200)
        item_id = res.json()["item"]["id"]
        self.addCleanup(self.client.delete, f"/vocabulary/{item_id}", headers=self.headers)

    def test_learn_without_fixes_returns_no_suggestion(self):
        res = self.client.post("/vocabulary/learn", headers=self.headers, json={
            "pasted": "send it to the team", "edited": "send it to a team",
        })
        self.assertEqual(res.status_code, 200)
        self.assertIsNone(res.json()["suggestion"])

    def test_dismiss_never_again(self):
        res = self.client.post("/vocabulary/learn/dismiss", headers=self.headers,
                               json={"heard": "grafanna", "corrected": "Grafana", "never_again": True})
        self.assertEqual(res.status_code, 200)
        res = self.client.post("/vocabulary/learn", headers=self.headers, json={
            "pasted": "check the grafanna dashboard", "edited": "check the Grafana dashboard",
        })
        self.assertIsNone(res.json()["suggestion"])


if __name__ == "__main__":
    unittest.main()
