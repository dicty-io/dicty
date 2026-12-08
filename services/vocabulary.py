"""One set of rules for applying the user's vocabulary (Words).

A vocabulary entry maps what Whisper tends to write (``word``, e.g. "kuber
netes") to what the user wants (``replacement``, e.g. "Kubernetes"). An entry
without a replacement only biases recognition.

Rules used by every transcription path:

* Replacements match whole words only, so "dicti" -> "Dicty" never turns
  "dictionary" into "Dictyonary". Spaces inside a multi-word entry match any
  run of whitespace.
* Longer entries win over shorter ones that overlap them, and every entry is
  applied in a single pass, so one replacement is never rewritten by another.
* Recognition hints (Whisper's initial prompt, Deepgram keyterms) use the
  correct spelling (the replacement), never the misheard one.
"""

from __future__ import annotations

import re
from typing import Dict, Iterable, List, Optional, Pattern, Tuple


def _norm(text: str) -> str:
    return " ".join(text.lower().split())


def _replacement_map(vocab: Iterable[Dict]) -> Dict[str, str]:
    mapping: Dict[str, str] = {}
    for v in vocab or []:
        word = _norm(str(v.get("word") or ""))
        replacement = str(v.get("replacement") or "").strip()
        if word and replacement and word not in mapping:
            mapping[word] = replacement
    return mapping


def _compile(mapping: Dict[str, str]) -> Tuple[Pattern[str], List[str]]:
    """One pattern with a named group per entry, and each group's replacement.

    The replacement is picked by which alternative matched, not by looking up
    the matched text: case-insensitive matching can match text that does not
    normalize back to the entry ("İstanbul" for "istanbul").
    """
    # Longest first so "kuber netes" wins over "kuber".
    words = sorted(mapping, key=len, reverse=True)
    alternatives = [
        f"(?P<v{i}>" + r"\s+".join(re.escape(part) for part in w.split(" ")) + ")"
        for i, w in enumerate(words)
    ]
    pattern = re.compile(r"(?<!\w)(?:" + "|".join(alternatives) + r")(?!\w)", re.IGNORECASE)
    return pattern, [mapping[w] for w in words]


_cache: Tuple[Optional[Tuple[Tuple[str, str], ...]], Optional[Tuple[Pattern[str], List[str]]]] = (None, None)


def apply_vocabulary(text: str, vocab: Iterable[Dict]) -> str:
    """Replace misheard words with the user's spelling, whole words only."""
    global _cache
    if not text:
        return text
    mapping = _replacement_map(vocab)
    if not mapping:
        return text
    key = tuple(sorted(mapping.items()))
    if _cache[0] != key:
        _cache = (key, _compile(mapping))
    pattern, replacements = _cache[1]
    return pattern.sub(lambda m: replacements[int(m.lastgroup[1:])], text)


def bias_terms(vocab: Iterable[Dict]) -> List[str]:
    """Terms to prime recognition with: the correct spelling of each entry."""
    terms: List[str] = []
    seen = set()
    for v in vocab or []:
        term = str(v.get("replacement") or "").strip() or str(v.get("word") or "").strip()
        if term and term.lower() not in seen:
            seen.add(term.lower())
            terms.append(term)
    return terms
