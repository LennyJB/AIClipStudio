"""Tests de la reconnaissance d'image (vision.py) avec un FAUX modèle et un FAUX FFmpeg."""

import json
import sys
import textwrap

import numpy as np
import pytest

import vision as v


def view(value: int) -> bytes:
    return bytes([value]) * v.VIEW_BYTES


def frame(value: int, center: int | None = None) -> bytes:
    """Un instant = image entière puis centre (même valeur par défaut)."""
    return view(value) + view(value if center is None else center)


def test_preprocess_forme_et_normalisation():
    x = v.preprocess([view(0), view(255)])
    assert x.shape == (2, 3, v.SIZE, v.SIZE)
    assert x.dtype == np.float32
    # Noir : (0 − moyenne) / écart-type ; blanc : (1 − moyenne) / écart-type, canal par canal.
    assert np.allclose(x[0, :, 0, 0], -v.MEAN / v.STD, atol=1e-5)
    assert np.allclose(x[1, :, 0, 0], (1 - v.MEAN) / v.STD, atol=1e-5)
    assert v.preprocess([]).shape == (0, 3, v.SIZE, v.SIZE)


def test_label_probs_additionne_les_descriptions_d_un_meme_type():
    # 3 descriptions : 2 pour « gaming », 1 pour « irl ». L'image ressemble à la 1re.
    text = np.array([[1, 0, 0], [0.9, 0.1, 0], [0, 0, 1]], dtype=np.float32)
    img = np.array([[1, 0.05, 0]], dtype=np.float32)
    (probs,) = v.label_probs(img, text, ["gaming", "gaming", "irl"])
    assert set(probs) == {"gaming", "irl"}
    assert probs["gaming"] > 0.99
    assert abs(sum(probs.values()) - 1) < 1e-3


class FakeModel:
    provider = "fake"

    def __init__(self):
        self.prompts = None

    def encode_text(self, prompts):
        self.prompts = prompts
        # Description i ↔ axe i.
        return np.eye(len(prompts), 4, dtype=np.float32)

    def encode_images(self, pixels):
        # Image claire → axe 0 (« jeu ») ; sombre → axe 1 (« webcam »).
        bright = pixels.mean(axis=(1, 2, 3)) > 0
        return np.array([[1, 0, 0, 0] if b else [0, 1, 0, 0] for b in bright], dtype=np.float32)


REQUEST = {
    "prompts": [
        {"label": "gaming", "text": "a screenshot of a video game"},
        {"label": "just_chatting", "text": "a person talking to a webcam"},
    ]
}


def test_classify_une_ligne_par_image_avec_son_instant():
    lines = []
    frames = [(0, frame(250)), (20_000, frame(5)), (40_000, frame(250))]
    done = v.classify(REQUEST, FakeModel(), frames, lines.append)
    out = [l for l in lines if l["type"] == "frame"]
    assert [l["tMs"] for l in out] == [0, 20_000, 40_000]
    assert out[0]["probs"]["gaming"] > 0.99
    assert out[1]["probs"]["just_chatting"] > 0.99
    assert done == {"type": "done", "frames": 3, "provider": "fake"}
    assert any(l["type"] == "progress" for l in lines)


def test_le_centre_l_emporte_sur_les_incrustations_des_coins():
    # Image entière « webcam » (sombre : webcam et chat dominent), centre « jeu » (clair).
    lines = []
    v.classify(REQUEST, FakeModel(), [(0, frame(5, center=250))], lines.append)
    (out,) = [l for l in lines if l["type"] == "frame"]
    assert out["probs"]["gaming"] > out["probs"]["just_chatting"]
    assert abs(out["probs"]["gaming"] - v.CENTER_WEIGHT) < 0.01


def test_classify_par_lots(monkeypatch):
    monkeypatch.setattr(v, "BATCH", 2)
    lines = []
    frames = [(i * 1000, frame(200)) for i in range(5)]
    done = v.classify(REQUEST, FakeModel(), frames, lines.append)
    assert done["frames"] == 5
    assert [l["tMs"] for l in lines if l["type"] == "progress"] == [1000, 3000, 4000]


def fake_ffmpeg(tmp_path, body: str):
    script = tmp_path / "fake_ffmpeg.py"
    script.write_text(textwrap.dedent(body), encoding="utf-8")
    return [sys.executable, str(script)]


def test_frames_from_ffmpeg_associe_images_et_instants(tmp_path):
    cmd = fake_ffmpeg(
        tmp_path,
        f"""
        import sys
        for i, t in enumerate([0.0, 20.04, 40.5]):
            sys.stderr.write(f"[Parsed_showinfo_3 @ 0x1] n: {{i}} pts: {{i}} pts_time:{{t}} duration: 1\\n")
            sys.stderr.flush()
            sys.stdout.buffer.write(bytes([i]) * {v.FRAME_BYTES})
            sys.stdout.flush()
        sys.stderr.write("autre ligne sans instant\\n")
        """,
    )
    got = list(v.frames_from_ffmpeg(cmd))
    assert [t for t, _ in got] == [0, 20_040, 40_500]
    assert [b[0] for _, b in got] == [0, 1, 2]


def test_frames_from_ffmpeg_echec_signale(tmp_path):
    cmd = fake_ffmpeg(
        tmp_path,
        """
        import sys
        sys.stderr.write("Invalid data found when processing input\\n")
        sys.exit(1)
        """,
    )
    with pytest.raises(RuntimeError, match="Invalid data"):
        list(v.frames_from_ffmpeg(cmd))


def test_frames_from_ffmpeg_image_incomplete(tmp_path):
    cmd = fake_ffmpeg(
        tmp_path,
        """
        import sys
        sys.stderr.write("[Parsed_showinfo_3 @ 0x1] n: 0 pts_time:1.0\\n")
        sys.stdout.buffer.write(b"abc")
        """,
    )
    with pytest.raises(RuntimeError, match="incomplète"):
        list(v.frames_from_ffmpeg(cmd))


def test_main_erreur_en_json(monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["vision.py", json.dumps({"modelDir": "/nulle/part"})])
    assert v.main() == 1
    line = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert line["type"] == "error"
