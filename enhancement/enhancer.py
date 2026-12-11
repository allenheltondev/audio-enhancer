"""Whole-file speech enhancement with Resemble Enhance.

Any format ffmpeg can read goes in; mono 44.1 kHz 24-bit audio comes out.
Long files are handled by upstream's own chunking (30 s windows, 1 s crossfade).
"""
from __future__ import annotations

import os
import pathlib
import subprocess
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
import torch

import assets

SAMPLE_RATE = 44_100
ASSETS_DIR = Path(os.environ.get("RESEMBLE_ASSETS", Path(__file__).resolve().parent.parent / ".cache" / "resemble-enhance"))
# Upstream defaults (its demo app with "denoise before enhancement" on). Tune by ear.
SETTINGS = {
    "nfe": int(os.environ.get("ENHANCE_NFE", "64")),
    "solver": os.environ.get("ENHANCE_SOLVER", "midpoint"),
    "lambd": float(os.environ.get("ENHANCE_LAMBD", "0.9")),
    "tau": float(os.environ.get("ENHANCE_TAU", "0.5")),
}


class UnreadableAudio(ValueError):
    """ffmpeg could not decode the input."""


def _upstream():
    source, model = assets.fetch(ASSETS_DIR)
    for path in (source, Path(__file__).resolve().parent / "compat"):
        if str(path) not in sys.path:
            sys.path.insert(0, str(path))
    if os.name == "nt":
        # The published hparams.yaml carries a PosixPath tag that cannot load on Windows.
        pathlib.PosixPath = pathlib.WindowsPath
    from resemble_enhance.enhancer.inference import enhance

    return enhance, model


def decode(path: Path) -> np.ndarray:
    try:
        result = subprocess.run(
            ["ffmpeg", "-nostdin", "-v", "error", "-i", str(path), "-map", "0:a:0",
             "-ac", "1", "-ar", str(SAMPLE_RATE), "-f", "f32le", "pipe:1"],
            capture_output=True, check=False,
        )
    except FileNotFoundError as error:
        raise RuntimeError("ffmpeg was not found on PATH") from error
    samples = np.frombuffer(result.stdout, dtype=np.float32)
    if result.returncode != 0 or samples.size == 0:
        raise UnreadableAudio(result.stderr.decode(errors="replace").strip()[-500:] or "no audio decoded")
    return samples


def enhance_file(source: Path, destination: Path, device: str | None = None, **overrides) -> None:
    """Enhance source and write destination (.wav or .flac, chosen by extension)."""
    samples = decode(source)
    enhance, model_dir = _upstream()
    device = device or ("cuda" if torch.cuda.is_available() else "cpu")
    with torch.inference_mode():
        output, rate = enhance(dwav=torch.from_numpy(samples.copy()), sr=SAMPLE_RATE, device=device,
                               run_dir=model_dir, **{**SETTINGS, **overrides})
    result = output.detach().cpu().numpy().astype(np.float32)
    peak = float(np.abs(result).max()) if result.size else 0.0
    if peak > 1.0:
        result /= peak  # avoid clipping when writing integer PCM
    destination.parent.mkdir(parents=True, exist_ok=True)
    sf.write(destination, result, rate, subtype="PCM_24")
