"""
Reconnaissance d'image LOCALE pour la détection des types de contenu (étape 9, détecteur v3).

Modèle : CLIP ViT-B/32 (OpenAI, licence MIT), exporté en ONNX, exécuté par ONNX Runtime (déjà
installé avec Faster-Whisper) : aucune dépendance supplémentaire, aucun appel réseau. Le modèle
est téléchargé une seule fois, sur demande explicite du créateur, par le serveur (empreintes
vérifiées) ; ce script ne télécharge jamais rien.

Fonctionnement (classification « zero-shot ») :
  1. chaque description textuelle (« a screenshot of a video game »…) est encodée une fois ;
  2. FFmpeg (commande construite et testée côté serveur) décode des images de l'original en
     lecture seule et produit, pour chaque instant, DEUX vues 224×224 empilées (224×448) en flux
     RGB brut : l'image entière, puis son centre ; le filtre `showinfo` donne l'instant source
     sur sa sortie d'erreur ;
  3. chaque vue est encodée ; la similarité cosinus avec chaque description, mise à l'échelle
     comme CLIP (×100) puis normalisée (softmax), donne une probabilité par description,
     additionnée par type de contenu ; les deux vues sont combinées (centre `CENTER_WEIGHT`).
     Le centre écarte la webcam et le chat incrustés dans les coins, qui faisaient prendre une
     partie de jeu pour une discussion face caméra.

Aucune image n'est écrite sur le disque ni conservée ; seules des probabilités sortent.

Protocole : requête JSON en premier argument (ou sur l'entrée standard), une ligne JSON par
événement sur la sortie standard (`frame`, `progress`, `done`, `error`).
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import threading
from typing import Callable, Iterable, Iterator

import numpy as np

SIZE = 224
VIEWS = 2  # image entière, puis centre
VIEW_BYTES = SIZE * SIZE * 3
FRAME_BYTES = VIEW_BYTES * VIEWS
# Poids de la vue du centre dans la probabilité d'un instant (l'image entière a le reste).
CENTER_WEIGHT = 0.6
MEAN = np.array([0.48145466, 0.4578275, 0.40821073], dtype=np.float32)
STD = np.array([0.26862954, 0.26130258, 0.27577711], dtype=np.float32)
# Échelle des logits de CLIP (exp(logit_scale) du modèle entraîné, plafonnée à 100).
LOGIT_SCALE = 100.0
BATCH = 16
PTS_RE = re.compile(r"\bpts_time:\s*(-?[\d.]+)")


def preprocess(frames: list[bytes]) -> np.ndarray:
    """Images RGB brutes 224×224 → tenseur (n, 3, 224, 224) normalisé comme CLIP."""
    if not frames:
        return np.zeros((0, 3, SIZE, SIZE), dtype=np.float32)
    arr = np.frombuffer(b"".join(frames), dtype=np.uint8).reshape(len(frames), SIZE, SIZE, 3)
    x = arr.astype(np.float32) / 255.0
    x = (x - MEAN) / STD
    return np.ascontiguousarray(x.transpose(0, 3, 1, 2))


def l2_normalize(v: np.ndarray) -> np.ndarray:
    n = np.linalg.norm(v, axis=-1, keepdims=True)
    return v / np.maximum(n, 1e-12)


def label_probs(image_embeds: np.ndarray, text_embeds: np.ndarray, labels: list[str]) -> list[dict]:
    """
    Probabilité de chaque ÉTIQUETTE (type de contenu) pour chaque image : softmax des similarités
    avec toutes les descriptions, additionnée par étiquette (plusieurs descriptions par type).
    """
    img = l2_normalize(image_embeds.astype(np.float32))
    txt = l2_normalize(text_embeds.astype(np.float32))
    logits = LOGIT_SCALE * img @ txt.T
    logits -= logits.max(axis=1, keepdims=True)
    p = np.exp(logits)
    p /= p.sum(axis=1, keepdims=True)
    keys = sorted(set(labels))
    out = []
    for row in p:
        acc = {k: 0.0 for k in keys}
        for prob, lab in zip(row, labels):
            acc[lab] += float(prob)
        out.append({k: round(v, 4) for k, v in acc.items()})
    return out


class ClipModel:
    """Encodeurs ONNX de CLIP (image et texte) et tokenizer, lus dans `model_dir`."""

    def __init__(self, model_dir: str):
        import onnxruntime as ort
        from tokenizers import Tokenizer

        opts = ort.SessionOptions()
        opts.log_severity_level = 3
        providers = ["CPUExecutionProvider"]
        self.vision = ort.InferenceSession(
            os.path.join(model_dir, "vision_model.onnx"), opts, providers=providers
        )
        self.text = ort.InferenceSession(
            os.path.join(model_dir, "text_model.onnx"), opts, providers=providers
        )
        self.tokenizer = Tokenizer.from_file(os.path.join(model_dir, "tokenizer.json"))
        self.provider = self.vision.get_providers()[0]

    @staticmethod
    def _output(session, outputs, wanted: str) -> np.ndarray:
        names = [o.name for o in session.get_outputs()]
        return outputs[names.index(wanted)] if wanted in names else outputs[0]

    def encode_text(self, prompts: list[str]) -> np.ndarray:
        # Une description à la fois : aucun remplissage, donc aucune ambiguïté sur le jeton de fin.
        inputs = {i.name for i in self.text.get_inputs()}
        rows = []
        for text in prompts:
            ids = np.array([self.tokenizer.encode(text).ids[:77]], dtype=np.int64)
            feed = {"input_ids": ids}
            if "attention_mask" in inputs:
                feed["attention_mask"] = np.ones_like(ids)
            rows.append(self._output(self.text, self.text.run(None, feed), "text_embeds")[0])
        return np.stack(rows)

    def encode_images(self, pixels: np.ndarray) -> np.ndarray:
        name = self.vision.get_inputs()[0].name
        return self._output(self.vision, self.vision.run(None, {name: pixels}), "image_embeds")


def frames_from_ffmpeg(cmd: list[str]) -> Iterator[tuple[int, bytes]]:
    """
    Lance FFmpeg (sans shell) et produit (instant source en ms, image RGB brute). Les instants
    viennent de `showinfo` (sortie d'erreur), dans le même ordre que les images.
    """
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    times: list[int] = []
    tail: list[str] = []
    cond = threading.Condition()
    done = {"stderr": False}

    def read_stderr():
        for raw in proc.stderr:  # type: ignore[union-attr]
            line = raw.decode("utf-8", "replace")
            m = PTS_RE.search(line) if "showinfo" in line else None
            with cond:
                if m:
                    times.append(max(0, round(float(m.group(1)) * 1000)))
                elif line.strip():
                    tail.append(line.strip())
                    del tail[:-20]
                cond.notify_all()
        with cond:
            done["stderr"] = True
            cond.notify_all()

    reader = threading.Thread(target=read_stderr, daemon=True)
    reader.start()
    k = 0
    try:
        while True:
            buf = proc.stdout.read(FRAME_BYTES)  # type: ignore[union-attr]
            if not buf:
                break
            if len(buf) < FRAME_BYTES:
                raise RuntimeError("image incomplète reçue de FFmpeg")
            with cond:
                cond.wait_for(lambda: len(times) > k or done["stderr"], timeout=60)
                if len(times) <= k:
                    raise RuntimeError("instant de l'image inconnu (showinfo absent)")
                t = times[k]
            k += 1
            yield t, buf
        code = proc.wait()
        reader.join(timeout=5)
        if code != 0:
            raise RuntimeError(f"FFmpeg a échoué (code {code}) : {' | '.join(tail[-3:])}")
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


def classify(
    request: dict,
    model,
    frames: Iterable[tuple[int, bytes]],
    emit: Callable[[dict], None],
) -> dict:
    """Classe chaque image ; émet une ligne `frame` par image. Renvoie le résumé `done`."""
    prompts = request["prompts"]
    labels = [p["label"] for p in prompts]
    text_embeds = model.encode_text([p["text"] for p in prompts])
    batch: list[tuple[int, bytes]] = []
    count = 0

    def flush():
        nonlocal count
        if not batch:
            return
        views = [b[i * VIEW_BYTES : (i + 1) * VIEW_BYTES] for _, b in batch for i in range(VIEWS)]
        per_view = label_probs(model.encode_images(preprocess(views)), text_embeds, labels)
        for k, (t, _) in enumerate(batch):
            whole, center = per_view[VIEWS * k], per_view[VIEWS * k + 1]
            probs = {
                lab: round((1 - CENTER_WEIGHT) * whole[lab] + CENTER_WEIGHT * center[lab], 4)
                for lab in whole
            }
            emit({"type": "frame", "tMs": t, "probs": probs})
            count += 1
        emit({"type": "progress", "tMs": batch[-1][0]})
        batch.clear()

    for item in frames:
        batch.append(item)
        if len(batch) >= BATCH:
            flush()
    flush()
    return {"type": "done", "frames": count, "provider": getattr(model, "provider", "fake")}


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    def emit(obj: dict) -> None:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
        sys.stdout.flush()

    try:
        # Requête en argument (lancement sans shell par le serveur), sinon sur l'entrée standard.
        request = json.loads(sys.argv[1] if len(sys.argv) > 1 else sys.stdin.read())
        model = ClipModel(request["modelDir"])
        cmd = [request["ffmpeg"], *request["ffmpegArgs"]]
        emit(classify(request, model, frames_from_ffmpeg(cmd), emit))
        return 0
    except Exception as err:  # noqa: BLE001 — message transmis tel quel au serveur
        emit({"type": "error", "message": str(err)[:500]})
        return 1


if __name__ == "__main__":
    sys.exit(main())
