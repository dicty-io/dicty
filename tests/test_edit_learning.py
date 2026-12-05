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
        vocab = self.client.get("/vocabulary", headers=self.headers).json()["vocabulary"]
        self.assertTrue(any(v["word"] == "grafanna" and v["replacement"] == "Grafana" for v in vocab))

        # Already in the vocabulary: no new suggestion.
        res = self.client.post("/vocabulary/learn", headers=self.headers, json={
            "pasted": "open grafanna", "edited": "open Grafana",
        })
        self.assertIsNone(res.json()["suggestion"])
        self.client.delete(f"/vocabulary/{item_id}", headers=self.headers)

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
