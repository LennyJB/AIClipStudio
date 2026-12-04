"""
Banc d'essai de la transcription (Faster-Whisper) sur un échantillon IDENTIQUE pour toutes les
configurations : périphérique, type de calcul, batching, taille de lot, taille du faisceau.

Usage (depuis la racine du dépôt) :
  .venv\\Scripts\\python.exe packages/transcription/python/benchmark.py ^
      --wav storage/processing/<id>/transcription/<cle>-a2.wav --start 600 --duration 600 ^
      --model large-v3-turbo --configs cuda:float16:0 cuda:float16:8 cuda:float16:16 cpu:int8:0

Chaque configuration s'écrit `device:compute_type:batch_size[:beam_size]` (batch 0 = séquentiel).
Mesures : temps de chargement, temps de transcription, vitesse (× temps réel), pic de VRAM
(nvidia-smi, échantillonné toutes les 200 ms) et écart de texte (taux d'erreur de mots, WER) par
rapport à la PREMIÈRE configuration, prise comme référence. Rien n'est envoyé sur le réseau
(hors téléchargement du modèle au premier usage). Le résultat est écrit en JSON sur stdout.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import threading
import time
from typing import Optional

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from worker import SAMPLE_RATE, read_wav_slice, register_nvidia_dll_dirs  # noqa: E402


def parse_config(text: str) -> dict:
    parts = text.split(":")
    if len(parts) not in (3, 4):
        raise argparse.ArgumentTypeError(f"configuration invalide : {text!r}")
    device, compute_type, batch = parts[0], parts[1], int(parts[2])
    if device not in ("cuda", "cpu"):
        raise argparse.ArgumentTypeError(f"périphérique invalide : {device!r}")
    beam = int(parts[3]) if len(parts) == 4 else 5
    return {"device": device, "computeType": compute_type, "batchSize": batch, "beamSize": beam}


def words(text: str) -> list[str]:
    return re.findall(r"[\w']+", text.lower())


def word_error_rate(reference: list[str], hypothesis: list[str]) -> Optional[float]:
    """Distance d'édition au niveau des mots / nombre de mots de la référence."""
    if not reference:
        return None
    prev = list(range(len(hypothesis) + 1))
    for i, r in enumerate(reference, 1):
        cur = [i] + [0] * len(hypothesis)
        for j, h in enumerate(hypothesis, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (r != h))
        prev = cur
    return prev[-1] / len(reference)


class VramSampler:
    """Pic de mémoire GPU utilisée (Mo), tous processus confondus, via nvidia-smi."""

    def __init__(self) -> None:
        self.peak: Optional[int] = None
        self.baseline: Optional[int] = self._read()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._loop, daemon=True)

    @staticmethod
    def _read() -> Optional[int]:
        try:
            out = subprocess.run(
                ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                capture_output=True, text=True, timeout=5, check=True,
            ).stdout
            return int(out.strip().splitlines()[0])
        except Exception:  # noqa: BLE001 - pas de GPU NVIDIA
            return None

    def _loop(self) -> None:
        while not self._stop.is_set():
            v = self._read()
            if v is not None:
                self.peak = v if self.peak is None else max(self.peak, v)
            self._stop.wait(0.2)

    def __enter__(self) -> "VramSampler":
        self._thread.start()
        return self

    def __exit__(self, *exc) -> None:
        self._stop.set()
        self._thread.join()


def run_config(cfg: dict, audio, model_name: str, download_root: Optional[str], language: Optional[str]) -> dict:
    from faster_whisper import BatchedInferencePipeline, WhisperModel

    with VramSampler() as vram:
        t0 = time.perf_counter()
        model = WhisperModel(model_name, device=cfg["device"], compute_type=cfg["computeType"],
                             download_root=download_root)
        pipe = BatchedInferencePipeline(model=model) if cfg["batchSize"] > 0 else model
        load_s = time.perf_counter() - t0
        kwargs = {"language": language, "beam_size": cfg["beamSize"], "word_timestamps": True,
                  "vad_filter": True}
        if cfg["batchSize"] > 0:
            kwargs["batch_size"] = cfg["batchSize"]
        t1 = time.perf_counter()
        segments, info = pipe.transcribe(audio, **kwargs)
        text = " ".join(s.text.strip() for s in segments)
        run_s = time.perf_counter() - t1
    del pipe, model
    audio_s = len(audio) / SAMPLE_RATE
    return {
        **cfg,
        "loadSec": round(load_s, 2),
        "transcribeSec": round(run_s, 2),
        "realtimeFactor": round(audio_s / run_s, 1) if run_s > 0 else None,
        "vramPeakMb": vram.peak,
        "vramBaselineMb": vram.baseline,
        "language": info.language,
        "wordCount": len(words(text)),
        "text": text,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--wav", required=True)
    ap.add_argument("--start", type=float, default=0, help="début de l'échantillon (s)")
    ap.add_argument("--duration", type=float, default=600, help="durée de l'échantillon (s)")
    ap.add_argument("--model", default="large-v3-turbo")
    ap.add_argument("--model-dir", default="storage/models")
    ap.add_argument("--language", default=None)
    ap.add_argument("--configs", nargs="+", type=parse_config, required=True)
    ap.add_argument("--keep-text", action="store_true", help="garder le texte complet dans le JSON")
    args = ap.parse_args()

    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")  # JSON en UTF-8 même sous Windows (cp1252)
    register_nvidia_dll_dirs()
    start_ms = int(args.start * 1000)
    audio = read_wav_slice(args.wav, start_ms, start_ms + int(args.duration * 1000))
    results = []
    for cfg in args.configs:
        print(f"[bench] {cfg}", file=sys.stderr, flush=True)
        try:
            results.append(run_config(cfg, audio, args.model, args.model_dir, args.language))
        except Exception as err:  # noqa: BLE001 - on note l'échec et on continue
            results.append({**cfg, "error": f"{type(err).__name__}: {err}"[:500]})
    reference = next((r for r in results if "text" in r), None)
    ref_words = words(reference["text"]) if reference else []
    for r in results:
        if "text" in r:
            wer = word_error_rate(ref_words, words(r["text"]))
            r["werVsReference"] = None if wer is None else round(wer, 4)
            if not args.keep_text:
                del r["text"]
    print(json.dumps({"model": args.model, "audioSec": round(len(audio) / SAMPLE_RATE, 1),
                      "reference": args.configs[0], "results": results}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
