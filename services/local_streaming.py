"""
Local transcription while the user is still speaking (faster-whisper on an NVIDIA card, or
GigaAM on the CPU).

Whisper needs about 0.3 to 2 s for a dictation, depending on its length. Done after the stop,
all of that is a wait. Here the work happens during the recording:

- At a pause, what was said since the last cut is transcribed in the background.
- If nothing more is said before the stop, that result is the final text, and the wait is over
  at once. People usually stop speaking a moment before they press the key.
- If the user goes on speaking, a phrase that is long enough is kept. So after the stop, only
  the speech since the last cut is left to do.

Like the cloud sessions this is best-effort: `finalize()` returns None on any problem, and the
caller transcribes the saved recording as a whole.

Threading: `feed()` runs on the recorder's audio thread and never waits for the model. The model
runs on one worker thread, so the parts stay in order.
"""
import asyncio
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from typing import List, Optional

import numpy as np

import gigaam
import transcribe_service as ts
from cloud_streaming import TARGET_SR, StreamSession, _resample_to_16k
from transcript_join import join_transcript_parts


class LocalLiveSession(StreamSession):
    FRAME_S = 0.02
    EARLY_PAUSE_S = 0.2        # transcribe ahead: the user may be about to stop
    CUT_PAUSE_S = 0.6          # a real pause between phrases
    MIN_SEGMENT_S = 6.0        # shorter parts lack context, which costs accuracy
    KEEP_SEGMENT_S = 10.0      # from this length on, the short pause is enough for a cut
    MAX_SEGMENT_S = 24.0       # Whisper works in windows of 30 s
    CUT_SEARCH_S = 6.0         # without a pause, cut at the quietest point of these last seconds
    CLICK_FRAMES = 3           # a key press is this short, a word is not
    MIN_VOICED_FRAMES = 5
    LANGUAGE_AFTER_S = 3.0     # of speech
    SURE_LANGUAGE = 0.9

    def __init__(self, model, model_id: str, model_size: str, sample_rate: int, *, language: str = "auto", prompt: str = "", label: str = ""):
        self.model = model
        self.model_id = model_id
        self.sample_rate = int(sample_rate)
        self.language = language
        self.prompt = prompt
        # The same label as for a whole recording: it is the same model.
        self.label = label or f"faster-whisper ({model_size})"
        self._lock = threading.Lock()
        self._worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="local-live")
        self._frame = max(1, int(self.FRAME_S * self.sample_rate))
        self._rest = np.zeros(0, dtype=np.float32)   # less than one frame
        self._frames: List[np.ndarray] = []          # since the last cut
        self._levels: List[float] = []               # loudness of each of them
        self._recent: List[float] = []               # loudness of the last seconds, across cuts
        self._parts: List[Future] = []
        self._early: Optional[Future] = None
        self._early_frames = 0                       # how many frames it covers
        self._language_asked = language != "auto"
        self._closed = False
        self._aborted = False

    # -- audio thread --
    def feed(self, chunk: np.ndarray) -> None:
        with self._lock:
            if self._closed:
                return
            audio = np.concatenate([self._rest, np.asarray(chunk, dtype=np.float32).reshape(-1)])
            count = len(audio) // self._frame
            self._rest = audio[count * self._frame:]
            for i in range(count):
                frame = audio[i * self._frame:(i + 1) * self._frame]
                level = float(np.sqrt(np.mean(frame * frame)))
                self._frames.append(frame)
                self._levels.append(level)
                self._recent.append(level)
            if count:
                del self._recent[:-int(10 / self.FRAME_S)]
                self._look_for_pause()

    def _silence_level(self) -> float:
        floor = float(np.percentile(self._recent, 10)) if self._recent else 0.0
        return min(max(floor * 2.0, 0.0025), 0.015)

    def _loud(self, start: int, end: Optional[int] = None) -> int:
        limit = self._silence_level()
        return sum(level > limit for level in self._levels[start:end])

    def _pause_of(self, seconds: float) -> bool:
        frames = int(seconds / self.FRAME_S)
        return len(self._levels) >= frames and self._loud(-frames) <= self.CLICK_FRAMES

    def _look_for_pause(self) -> None:
        if not self._language_asked and self._loud(0) * self.FRAME_S >= self.LANGUAGE_AFTER_S:
            self._language_asked = True
            self._worker.submit(self._detect_language, list(self._frames))
        if (self._early is not None and self._early_frames * self.FRAME_S >= self.KEEP_SEGMENT_S
                and not self._early_is_complete()):
            # The user goes on speaking. What was transcribed ahead is long enough to keep.
            self._parts.append(self._early)
            self._drop(self._early_frames)
        if len(self._levels) * self.FRAME_S >= self.MAX_SEGMENT_S:
            self._cut(self._quietest_point())
        elif self._pause_of(self.EARLY_PAUSE_S):
            if not self._early_is_complete() and self._loud(0) >= self.MIN_VOICED_FRAMES:
                if self._early is not None:
                    self._early.cancel()
                self._early_frames = len(self._frames)
                self._early = self._submit(self._frames)
            if len(self._levels) * self.FRAME_S >= self.MIN_SEGMENT_S and self._pause_of(self.CUT_PAUSE_S):
                self._cut(len(self._frames))

    def _quietest_point(self) -> int:
        width = int(0.2 / self.FRAME_S)
        first = len(self._levels) - int(self.CUT_SEARCH_S / self.FRAME_S)
        loudness = np.convolve(self._levels[first:], np.ones(width), mode="valid")
        return first + int(np.argmin(loudness)) + width // 2

    def _early_is_complete(self) -> bool:
        """Whether nothing was said after the part that was transcribed ahead."""
        return self._early is not None and self._loud(self._early_frames) <= self.CLICK_FRAMES

    def _cut(self, end: int) -> None:
        if end == len(self._frames) and self._early_is_complete():
            self._parts.append(self._early)
        else:
            if self._early is not None:
                self._early.cancel()
            if self._loud(0, end) >= self.MIN_VOICED_FRAMES:
                self._parts.append(self._submit(self._frames[:end]))
        self._drop(end)

    def _drop(self, end: int) -> None:
        self._early, self._early_frames = None, 0
        del self._frames[:end], self._levels[:end]

    def _submit(self, frames: List[np.ndarray]) -> Future:
        return self._worker.submit(self._transcribe, list(frames))

    # -- worker thread --
    def _detect_language(self, frames: List[np.ndarray]) -> None:
        """Finding out the language takes as long as transcribing a short phrase, so it is
        done once, early. As for a whole recording, one language counts for all of it."""
        if self._aborted or self.language != "auto":
            return
        try:
            audio = _resample_to_16k(np.concatenate(frames), self.sample_rate)
            language, probability, _ = self.model.detect_language(audio)
            if probability >= self.SURE_LANGUAGE:
                self.language = language
        except Exception as e:
            print(f"[!] Could not detect the language ahead: {e}")

    def _transcribe(self, frames: List[np.ndarray]) -> str:
        if self._aborted:
            return ""
        audio = _resample_to_16k(np.concatenate(frames), self.sample_rate)
        # Without silence at the end, Whisper may drop the last word.
        audio = np.concatenate([audio, np.zeros(int(0.3 * TARGET_SR), dtype=np.float32)])
        started = time.perf_counter()
        segments, info = self.model.transcribe(
            np.clip(audio, -1.0, 1.0), **ts.faster_whisper_options(self.prompt, self.language))
        text = join_transcript_parts([segment.text for segment in segments])
        if text and self.language == "auto" and info.language_probability >= self.SURE_LANGUAGE:
            self.language = info.language
        print(f"[*] Transcribed {len(audio) / TARGET_SR:.1f}s ahead in {(time.perf_counter() - started) * 1000:.0f} ms")
        return text

    # -- engine loop --
    async def finalize(self, timeout: float = 30.0) -> Optional[str]:
        with self._lock:
            self._closed = True
            if len(self._rest):
                self._frames.append(self._rest)
                self._levels.append(float(np.sqrt(np.mean(self._rest * self._rest))))
            if self._frames:
                self._cut(len(self._frames))
        try:
            if not self._parts:
                return None
            texts = await asyncio.wait_for(
                asyncio.gather(*[asyncio.wrap_future(part) for part in self._parts]), timeout=timeout)
            # The parts don't overlap, so a word at the seam that comes twice was said twice.
            return join_transcript_parts(texts, separate_responses=True, dedupe_overlap=False)
        except Exception as e:
            print(f"[!] Transcribing ahead failed ({e}); transcribing the whole recording")
            return None
        finally:
            self._worker.shutdown(wait=False, cancel_futures=True)

    def abort(self) -> None:
        self._closed = True
        self._aborted = True
        self._worker.shutdown(wait=False, cancel_futures=True)


def create_session(model_id: str, sample_rate: int, *, language: str, prompt: str) -> Optional[LocalLiveSession]:
    """A session if the selected model is ready on the graphics card, else None.

    On the CPU Whisper can fall behind the user, and would then make the wait longer. GigaAM
    needs about 0.03 s there for a second of speech, so it always keeps up."""
    if model_id == gigaam.MODEL_ID:
        model = gigaam.live_model(language)
        if model is None:
            return None
        # It has no language setting, so there is nothing to detect.
        return LocalLiveSession(model, model_id, model_id, sample_rate,
                                language="ru" if language == "auto" else language, label="GigaAM v4")
    size = ts.resolve_faster_whisper_model_name(model_id, language)
    model = ts.loaded_faster_whisper(size)
    if model is None or ts._device_of(model) != "cuda":
        return None
    return LocalLiveSession(model, model_id, size, sample_rate, language=language, prompt=prompt)
