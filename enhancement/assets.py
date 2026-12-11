"""Download the pinned Resemble Enhance source and weights (checksum-verified)."""
from __future__ import annotations

import hashlib
import shutil
import sys
import tarfile
import urllib.request
from pathlib import Path

COMMIT = "8e978149bfe8abab3eb77d965d579a111afdb0ff"
SOURCE_URL = f"https://github.com/resemble-ai/resemble-enhance/archive/{COMMIT}.tar.gz"
MODEL_URL = "https://huggingface.co/ResembleAI/resemble-enhance/resolve/main/enhancer_stage2"
MODEL_FILES = {
    "hparams.yaml": "80c3f15bc5a5b2cacf2c698699a0f6599d62911c0d53e1d6dee895c0d7cbaeac",
    "ds/G/latest": "37a8eec1ce19687d132fe29051dca629d164e2c4958ba141d5f4133a33f0688f",
    "ds/G/default/mp_rank_00_model_states.pt": "f9d035f318de3e6d919bc70cf7ad7d32b4fe92ec5cbe0b30029a27f5db07d9d6",
}


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while block := stream.read(1 << 20):
            digest.update(block)
    return digest.hexdigest()


def _download(url: str, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_name(target.name + ".partial")
    print(f"downloading {url}", file=sys.stderr)
    with urllib.request.urlopen(url) as response, partial.open("wb") as stream:
        shutil.copyfileobj(response, stream)
    partial.replace(target)


def fetch(root: Path) -> tuple[Path, Path]:
    """Ensure source and model exist under root; return (source_dir, model_dir)."""
    source, model = root / "source", root / "model"
    if not (source / "resemble_enhance").is_dir():
        archive = root / "source.tar.gz"
        _download(SOURCE_URL, archive)
        with tarfile.open(archive) as tar:
            tar.extractall(root, filter="data")
        shutil.rmtree(source, ignore_errors=True)
        (root / f"resemble-enhance-{COMMIT}").rename(source)
        archive.unlink()
    for name, expected in MODEL_FILES.items():
        path = model / name
        if not path.is_file():
            _download(f"{MODEL_URL}/{name}", path)
        if _sha256(path) != expected:
            path.unlink()
            raise RuntimeError(f"checksum mismatch for {name}; deleted it, run again")
    return source, model


if __name__ == "__main__":
    fetch(Path(sys.argv[1]))
