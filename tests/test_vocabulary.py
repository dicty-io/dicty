"""
tests/test_vocabulary.py
========================
Vocabulary is applied the same way on every path: whole words only, longest
entry first, one pass, and recognition hints use the correct spelling.
"""
import _bootstrap  # noqa: F401
import unittest

from services.stores import DEFAULT_VOCABULARY
from services.vocabulary import apply_vocabulary, bias_terms
from transcribe_service import postprocess_transcript


class TestApplyVocabulary(unittest.TestCase):
    def test_never_replaces_inside_a_word(self):
        vocab = [{"word": "dicti", "replacement": "Dicty"}, {"word": "velaro", "replacement": "Velero"}]
        self.assertEqual(apply_vocabulary("open the dictionary", vocab), "open the dictionary")
        self.assertEqual(apply_vocabulary("two velaros here", vocab), "two velaros here")
        self.assertEqual(apply_vocabulary("I use dicti daily", vocab), "I use Dicty daily")

    def test_default_vocabulary_keeps_ordinary_words(self):
        text = "the dictionary has a jsonify helper"
        self.assertEqual(apply_vocabulary(text, DEFAULT_VOCABULARY), text)

    def test_multi_word_entries_match_any_whitespace_and_case(self):
        vocab = [{"word": "kuber netes", "replacement": "Kubernetes"}]
        self.assertEqual(apply_vocabulary("deploy to Kuber  netes now", vocab), "deploy to Kubernetes now")

    def test_longest_entry_wins_and_no_chained_rewrites(self):
        vocab = [
            {"word": "kuber", "replacement": "Kube"},
            {"word": "kuber netes", "replacement": "Kubernetes"},
            {"word": "kubernetes", "replacement": "K8s"},
        ]
        self.assertEqual(apply_vocabulary("kuber netes and kuber", vocab), "Kubernetes and Kube")

    def test_punctuation_next_to_a_term(self):
        vocab = [{"word": "next js", "replacement": "Next.js"}]
        self.assertEqual(apply_vocabulary("we use next js, mostly.", vocab), "we use Next.js, mostly.")

    def test_case_insensitive_match_that_does_not_normalize_back(self):
        vocab = [{"word": "istanbul", "replacement": "Istanbul"}]
        self.assertEqual(apply_vocabulary("flights to İstanbul and ISTANBUL", vocab),
                         "flights to Istanbul and Istanbul")

    def test_bias_only_entries_do_not_rewrite(self):
        vocab = [{"word": "Velero", "replacement": ""}]
        self.assertEqual(apply_vocabulary("velero backups", vocab), "velero backups")

    def test_postprocess_uses_the_same_rules(self):
        vocab = [{"word": "dicti", "replacement": "Dicty"}]
        self.assertEqual(postprocess_transcript("open the dictionary in dicti", vocab),
                         "open the dictionary in Dicty")


class TestBiasTerms(unittest.TestCase):
    def test_uses_correct_spelling(self):
        vocab = [
            {"word": "cooper netties", "replacement": "Kubernetes"},
            {"word": "Velero", "replacement": ""},
            {"word": "kubernetes", "replacement": "Kubernetes"},
        ]
        self.assertEqual(bias_terms(vocab), ["Kubernetes", "Velero"])

    def test_blank_replacement_falls_back_to_word(self):
        self.assertEqual(bias_terms([{"word": "Velero", "replacement": "  "}]), ["Velero"])


if __name__ == "__main__":
    unittest.main()
