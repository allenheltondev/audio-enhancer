"""Enhance a file or a folder of files locally.

    python enhancement/cli.py recordings/ enhanced/
    python enhancement/cli.py noisy.m4a clean.wav --nfe 32
"""
from __future__ import annotations

import argparse
import time
from pathlib import Path

from enhancer import SETTINGS, UnreadableAudio, enhance_file


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("source", type=Path, help="audio file, or a folder of audio files")
    parser.add_argument("destination", type=Path, help="output file, or output folder when source is a folder")
    parser.add_argument("--nfe", type=int, default=SETTINGS["nfe"], help="quality steps; higher is slower (default %(default)s)")
    parser.add_argument("--lambd", type=float, default=SETTINGS["lambd"], help="denoise strength 0-1 (default %(default)s)")
    parser.add_argument("--tau", type=float, default=SETTINGS["tau"], help="prior temperature 0-1 (default %(default)s)")
    parser.add_argument("--device", default=None, help="cuda or cpu (default: cuda when available)")
    args = parser.parse_args()

    if args.source.is_dir():
        jobs = [(path, args.destination / f"{path.stem}.wav") for path in sorted(args.source.iterdir()) if path.is_file()]
    else:
        jobs = [(args.source, args.destination)]
    failed = 0
    for source, destination in jobs:
        started = time.perf_counter()
        try:
            enhance_file(source, destination, device=args.device, nfe=args.nfe, lambd=args.lambd, tau=args.tau)
        except UnreadableAudio as error:
            failed += 1
            print(f"skipped {source}: {error}")
            continue
        print(f"{source} -> {destination} ({time.perf_counter() - started:.1f}s)")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
