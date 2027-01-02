"""
GigaAM v4, a speech model by Sber for Russian and English (MIT licence), on the CPU.

It runs with ONNX Runtime through onnx-asr, so it needs no NVIDIA card. There is no language
setting: the model writes down both languages, also when they are mixed in one sentence. It
takes no vocabulary hints and can't translate, so for those cases and for all other languages
`transcribe_service` uses an installed Whisper model.
"""
import hashlib
import os
import threading
import types
from typing import List, NamedTuple, Optional

import numpy as np

MODEL_ID = "gigaam-v4"
LANGUAGES = ("auto", "ru", "en")
SAMPLE_RATE = 16000

# One fixed version of the files, so that an update of the repository can't change or break it.
BASE_URL = "https://huggingface.co/istupakov/gigaam-v4-onnx/resolve/8dc5855a691fb7f77081a46bf74c33980647c137/"
# name -> (bytes, sha256)
FILES = {
    "config.json": (259, "90a6eaf3b2c8de5b64cd42cebd7b7816a0cec6d75cc175b6647b84b1a0649b7d"),
    "v4_rnnt_e2e_vocab.txt": (9982, "4af4f59269ff664ea6a55838b12fa0cb5e07bd5e019202b4d38b3fbc9275e923"),
    "v4_rnnt_e2e_decoder.int8.onnx": (2156695, "8a2c5bda3f593e74edca88a63fc1fc29925a78f37ca31ec4a1183ba6449d6612"),
    "v4_rnnt_e2e_joint.int8.onnx": (704031, "b8a9206d22d64530a1ec8171f5a346da40da12f7af5d3a02d49c6fd0e4b19d03"),
    "v4_rnnt_encoder.int8.onnx": (249687548, "2709bd3955d33d3f966e2ede092f957bf629010f48fbc120e3773343d8c7f922"),
}

THREADS = 4            # measured: more threads are slower, as some of them land on the slow cores
MAX_PART_S = 24.0      # the model was made for recordings of up to about 25 s
PAD_S = 0.2
MIN_PART_S = 0.1

_model = None
_lock = threading.Lock()


class Line(NamedTuple):
    start: float  # seconds
    end: float
    text: str


def can_handle(language: str = "auto", translate_to_english: bool = False) -> bool:
    return not translate_to_english and (language or "auto").lower() in LANGUAGES


def model_dir(models_dir: str) -> str:
    return os.path.join(models_dir, MODEL_ID)


def is_downloaded(models_dir: str) -> bool:
    folder = model_dir(models_dir)
    try:
        return all(os.path.getsize(os.path.join(folder, name)) == size for name, (size, _) in FILES.items())
    except OSError:
        return False


def download(models_dir: str, on_progress, is_cancelled) -> bool:
    """Downloads and checks the files. False if the user cancelled; raises on an error."""
    import httpx
    folder = model_dir(models_dir)
    os.makedirs(folder, exist_ok=True)
    total = sum(size for size, _ in FILES.values())
    done = 0
    timeout = httpx.Timeout(connect=30.0, read=120.0, write=60.0, pool=30.0)
    for name, (size, sha256) in FILES.items():
        path = os.path.join(folder, name)
        part = path + ".part"
        digest = hashlib.sha256()
        try:
            with httpx.stream("GET", BASE_URL + name, follow_redirects=True, timeout=timeout) as response:
                response.raise_for_status()
                with open(part, "wb") as f:
                    for chunk in response.iter_bytes(chunk_size=1024 * 1024):
                        if is_cancelled():
                            return False
                        f.write(chunk)
                        digest.update(chunk)
                        done += len(chunk)
                        on_progress(min(99.0, done / total * 100.0))
            if digest.hexdigest() != sha256:
                raise RuntimeError(f"{name} arrived damaged")
            os.replace(part, path)
        finally:
            if os.path.exists(part):
                os.remove(part)
    return True


def loaded():
    """The model if it is in memory already, else None."""
    return _model


def load():
    """Returns the model. It is loaded once and then stays in memory."""
    global _model
    if _model is not None:
        return _model
    with _lock:
        if _model is None:
            import onnx_asr
            import onnxruntime
            from model_manager import MODELS_DIR
            if not is_downloaded(MODELS_DIR):
                raise FileNotFoundError("GigaAM v4 is not downloaded")
            options = onnxruntime.SessionOptions()
            options.intra_op_num_threads = min(THREADS, os.cpu_count() or THREADS)
            model = onnx_asr.load_model(
                "gigaam-v4-e2e-rnnt", model_dir(MODELS_DIR), quantization="int8",
                sess_options=options, providers=["CPUExecutionProvider"]).with_timestamps()
            # The first run is slower than all others.
            model.recognize(np.zeros(SAMPLE_RATE, dtype=np.float32), sample_rate=SAMPLE_RATE)
            _model = model
            print("[+] Loaded GigaAM v4 on the CPU (int8).")
    return _model


def unload() -> None:
    global _model
    with _lock:
        _model = None


def _speech_parts(audio: np.ndarray) -> List[tuple]:
    """(start, end) in samples of the parts with speech. Neighbours are joined while they fit
    into the model, as whole sentences are recognised better than pieces."""
    from faster_whisper.vad import VadOptions, get_speech_timestamps
    spans = get_speech_timestamps(audio, VadOptions(
        min_silence_duration_ms=350, speech_pad_ms=int(PAD_S * 1000), max_speech_duration_s=MAX_PART_S))
    parts: List[tuple] = []
    for span in spans:
        if parts and span["end"] - parts[-1][0] <= MAX_PART_S * SAMPLE_RATE:
            parts[-1] = (parts[-1][0], span["end"])
        else:
            parts.append((span["start"], span["end"]))
    return [part for part in parts if part[1] - part[0] >= MIN_PART_S * SAMPLE_RATE]


def _sentences(result, offset: float, end: float) -> List[Line]:
    """Splits one part into sentences, each with its time."""
    lines: List[Line] = []
    text, start = "", None
    tokens = list(zip(result.tokens or [], result.timestamps or []))
    for i, (token, time) in enumerate(tokens):
        if start is None:
            start = offset + time
        text += token
        starts_word = i + 1 == len(tokens) or tokens[i + 1][0].startswith(" ")
        if text.rstrip().endswith((".", "?", "!", "…")) and starts_word:
            lines.append(Line(start, offset + time, text.strip()))
            text, start = "", None
    if text.strip():
        lines.append(Line(start, end, text.strip()))
    if not lines and (result.text or "").strip():
        lines.append(Line(offset, end, result.text.strip()))
    return lines


def transcribe(audio: np.ndarray, is_cancelled=lambda: False) -> List[Line]:
    """Sentences with their times. Empty if nobody speaks. `audio`: 16 kHz, mono, float."""
    model = load()
    lines: List[Line] = []
    for start, end in _speech_parts(audio):
        if is_cancelled():
            break
        result = model.recognize(audio[start:end], sample_rate=SAMPLE_RATE)
        lines += _sentences(result, start / SAMPLE_RATE, end / SAMPLE_RATE)
    return lines


def read_audio(path: str) -> np.ndarray:
    """Any audio file as 16 kHz mono."""
    from faster_whisper.audio import decode_audio
    return decode_audio(path, sampling_rate=SAMPLE_RATE)


class LiveModel:
    """GigaAM with the call that `local_streaming` makes to a faster-whisper model."""

    def transcribe(self, audio: np.ndarray, **_):
        segments = [types.SimpleNamespace(text=line.text) for line in transcribe(audio)]
        return segments, types.SimpleNamespace(language="", language_probability=0.0)


def live_model(language: str) -> Optional[LiveModel]:
    """For transcribing while the user speaks: only if the model is ready and fits the language."""
    return LiveModel() if _model is not None and can_handle(language) else None
