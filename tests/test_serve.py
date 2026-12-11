"""Server wrapper tests. The model is faked; run enhancement/cli.py on real audio to hear results."""
import sys
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "enhancement"))
import enhancer  # noqa: E402
import serve  # noqa: E402


@pytest.fixture
def client(monkeypatch):
    def fake_upstream():
        def enhance(dwav, sr, device, run_dir, **settings):
            return dwav * 2.0, sr  # loud enough to exercise the clipping guard
        return enhance, Path("unused")

    monkeypatch.setattr(enhancer, "_upstream", fake_upstream)
    monkeypatch.setattr(serve.torch.cuda, "is_available", lambda: True)
    return TestClient(serve.app)


def tone(tmp_path, channels=2, rate=48_000) -> bytes:
    samples = 0.8 * np.sin(2 * np.pi * 220 * np.arange(rate) / rate)
    path = tmp_path / "tone.wav"
    sf.write(path, np.stack([samples] * channels, axis=1), rate)
    return path.read_bytes()


def test_ping(client):
    assert client.get("/ping").json() == {"status": "ok"}


def test_invocation_returns_mono_flac_without_clipping(client, tmp_path):
    response = client.post("/invocations", content=tone(tmp_path), headers={"content-type": "audio/wav"})
    assert response.status_code == 200
    assert response.headers["content-type"] == "audio/flac"
    out = tmp_path / "out.flac"
    out.write_bytes(response.content)
    samples, rate = sf.read(out)
    assert rate == 44_100 and samples.ndim == 1
    assert abs(len(samples) - 44_100) <= 2
    assert np.abs(samples).max() <= 1.0


def test_unreadable_input_is_a_422(client):
    response = client.post("/invocations", content=b"not audio")
    assert response.status_code == 422
    assert response.json()["error"] == "UNREADABLE_AUDIO"
