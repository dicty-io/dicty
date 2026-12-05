"""Learn vocabulary from the user's own corrections.

After Dicty pastes a dictation, the macOS client watches the text field it
pasted into for a short while. When the user fixes a word that Whisper got
wrong ("cooper netties" -> "Kubernetes", "velaro" -> "Velero"), the client sends
the pasted text and the corrected text here. This module finds those small word
substitutions and offers them as vocabulary entries. Nothing is added to the
vocabulary until the user accepts the suggestion.

It is deliberately conservative: a substantial rewrite, grammar edits on short
function words, punctuation-only changes and the capital letter at the start of
a sentence are not treated as recognition mistakes.
"""

from __future__ import annotations

import difflib
import json
import os
import re
import threading
import time
from typing import Dict, List, Optional, Tuple

from services import paths

LEARNED_FILE = os.path.join(paths.DATA_DIR, "learned_corrections.json")

# Longest text the client may send for one comparison (pasted or edited).
MAX_TEXT_CHARS = 5000
# A correction is at most this many words on either side.
MAX_PHRASE_WORDS = 3
# Below this word-level similarity the user rewrote the text instead of fixing it.
MIN_TEXT_SIMILARITY = 0.5
# Minimum spelling similarity between what was heard and the correction.
MIN_PHRASE_SIMILARITY = 0.45

_PUNCT = "\"'`.,!?;:()[]{}<>«»„“”‘’…"

# Short words whose changes are grammar edits, not misrecognitions.
_FUNCTION_WORDS = {
    "a", "an", "the", "and", "or", "but", "of", "at", "for", "with", "to", "in",
    "on", "by", "from", "as", "is", "are", "was", "were", "be", "been", "it",
    "its", "it's", "this", "that", "these", "those", "i", "you", "he", "she",
    "we", "they", "me", "him", "her", "us", "them", "my", "your", "our", "their",
    "his", "not", "no", "so", "if", "then", "than", "do", "does", "did", "have",
    "has", "had", "will", "would", "can", "could", "should", "just", "also",
}


_NUMBER_WORDS = {
    "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
    "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
    "seventeen", "eighteen", "nineteen", "twenty", "thirty", "forty", "fifty",
    "sixty", "seventy", "eighty", "ninety", "hundred", "thousand", "million",
    "billion", "first", "second", "third", "half", "quarter", "and",
}


def _is_number_phrase(text: str) -> bool:
    words = [w for w in re.split(r"[\s\-]+", text.lower()) if w]
    return bool(words) and all(w in _NUMBER_WORDS or w.isdigit() for w in words)


def _letters(text: str) -> str:
    return re.sub(r"[\s\-_.]+", "", text)


def _core(token: str) -> str:
    """A word without the punctuation around it."""
    return token.strip(_PUNCT)


def _compact(text: str) -> str:
    return re.sub(r"[\s\-_.]+", "", text.lower())


def _starts_sentence(tokens: List[str], index: int) -> bool:
    if index == 0:
        return True
    return tokens[index - 1].rstrip("\"')”’").endswith((".", "!", "?", ":"))


def _is_plausible_fix(heard: str, corrected: str, at_sentence_start: bool) -> bool:
    if not heard or not corrected or heard == corrected:
        return False
    if len(corrected) < 2 or not re.search(r"[^\W\d_]", corrected):
        return False
    heard_words = heard.lower().split()
    corrected_words = corrected.lower().split()
    if all(w in _FUNCTION_WORDS for w in heard_words) or all(w in _FUNCTION_WORDS for w in corrected_words):
        return False
    # Number formatting ("twenty one" -> "twenty-one" / "21") is a style choice.
    if _is_number_phrase(heard) or _is_number_phrase(corrected):
        return False
    # Only spaces/hyphens/dots moved and no letter changed case ("e mail" ->
    # "e-mail"): formatting, not a misheard word. "fast api" -> "FastAPI" stays.
    if _letters(heard) == _letters(corrected):
        return False
    if heard.lower() == corrected.lower():
        # Case-only fix: learn "kubernetes" -> "Kubernetes", but not the capital
        # letter the user added at the start of a sentence.
        if at_sentence_start and heard[1:] == corrected[1:]:
            return False
        return True
    similarity = difflib.SequenceMatcher(None, _compact(heard), _compact(corrected)).ratio()
    return similarity >= MIN_PHRASE_SIMILARITY


def extract_corrections(pasted: str, edited: str) -> List[Tuple[str, str]]:
    """Word substitutions between what Dicty pasted and what the user kept.

    Returns (heard, corrected) pairs, in the order they appear in the text.
    """
    if not pasted or not edited or pasted == edited:
        return []
    if len(pasted) > MAX_TEXT_CHARS or len(edited) > MAX_TEXT_CHARS:
        return []

    a_tokens, b_tokens = pasted.split(), edited.split()
    a_cores = [_core(t) for t in a_tokens]
    b_cores = [_core(t) for t in b_tokens]
    matcher = difflib.SequenceMatcher(None, a_cores, b_cores, autojunk=False)
    if matcher.ratio() < MIN_TEXT_SIMILARITY:
        return []

    pairs: List[Tuple[str, str]] = []
    for op, i1, i2, j1, j2 in matcher.get_opcodes():
        if op != "replace":
            continue
        if i2 - i1 > MAX_PHRASE_WORDS or j2 - j1 > MAX_PHRASE_WORDS:
            continue
        heard = " ".join(c for c in a_cores[i1:i2] if c)
        corrected = " ".join(c for c in b_cores[j1:j2] if c)
        if _is_plausible_fix(heard, corrected, _starts_sentence(a_tokens, i1)):
            if (heard, corrected) not in pairs:
                pairs.append((heard, corrected))
    return pairs


def _key(heard: str, corrected: str) -> str:
    return f"{heard.lower()}→{corrected}"


class LearnedCorrections:
    """Corrections seen so far, and the ones the user said never to suggest."""

    def __init__(self, file_path: str = LEARNED_FILE):
        self.file_path = file_path
        self.lock = threading.Lock()

    def _read(self) -> Dict:
        try:
            with open(self.file_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                data.setdefault("candidates", {})
                data.setdefault("dismissed", [])
                return data
        except (OSError, ValueError):
            pass
        return {"candidates": {}, "dismissed": []}

    def _write(self, data: Dict) -> None:
        os.makedirs(os.path.dirname(os.path.abspath(self.file_path)), exist_ok=True)
        tmp_path = f"{self.file_path}.tmp.{os.getpid()}"
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
        os.replace(tmp_path, self.file_path)

    def record(self, pairs: List[Tuple[str, str]], vocabulary: List[Dict]) -> Optional[Dict]:
        """Remember the corrections and return the first one worth suggesting.

        A correction is not suggested when the user dismissed it for good, or
        when the vocabulary already maps the misheard words.
        """
        known = {str(v.get("word", "")).strip().lower() for v in vocabulary if v.get("replacement")}
        suggestion = None
        with self.lock:
            data = self._read()
            dismissed = set(data["dismissed"])
            for heard, corrected in pairs:
                key = _key(heard, corrected)
                entry = data["candidates"].get(key) or {"heard": heard, "corrected": corrected, "count": 0}
                entry["count"] += 1
                entry["last_seen"] = int(time.time())
                data["candidates"][key] = entry
                if suggestion is None and key not in dismissed and heard.lower() not in known:
                    suggestion = {"heard": heard, "corrected": corrected, "count": entry["count"]}
            if pairs:
                self._write(data)
        return suggestion

    def forget(self, heard: str, corrected: str, never_again: bool = False) -> None:
        with self.lock:
            data = self._read()
            key = _key(heard, corrected)
            data["candidates"].pop(key, None)
            if never_again and key not in data["dismissed"]:
                data["dismissed"].append(key)
            self._write(data)


learned_corrections = LearnedCorrections()
