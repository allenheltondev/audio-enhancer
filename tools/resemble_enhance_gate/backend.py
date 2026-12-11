from __future__ import annotations

import argparse
import json
import os
import pathlib
import subprocess
import sys
import time
from pathlib import Path

AWS_PREFIXES = ("AWS_", "AMAZON_")


def _require_no_aws_environment() -> None:
    leaked = sorted(key for key in os.environ if key.startswith(AWS_PREFIXES))
    if leaked:
        raise RuntimeError(f"AWS environment was not isolated: {', '.join(leaked)}")


def _git_head(source_dir: Path) -> str:
    return subprocess.check_output(
        ["git", "rev-parse", "HEAD"], cwd=source_dir, text=True, stderr=subprocess.STDOUT
    ).strip()


def run(manifest_path: Path, report_path: Path) -> None:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    source_dir = Path(manifest["source_dir"]).resolve()
    expected_commit = manifest["implementation_commit"]
    actual_commit = _git_head(source_dir)
    if actual_commit != expected_commit:
        raise RuntimeError(f"implementation commit mismatch: {actual_commit} != {expected_commit}")
    _require_no_aws_environment()
    compat_dir = Path(__file__).with_name("compat")
    sys.path.insert(0, str(source_dir))
    sys.path.insert(0, str(compat_dir))
    if os.name == "nt":
        # Upstream's published YAML contains a Python-specific PosixPath tag.
        pathlib.PosixPath = pathlib.WindowsPath

    import numpy as np
    import soundfile as sf
    import torch
    from resemble_enhance.enhancer.inference import enhance

    if not torch.cuda.is_available():
        raise RuntimeError("CUDA GPU is unavailable; CPU fallback is forbidden for this gate")
    device = torch.device("cuda")
    settings = manifest["inference"]
    model_dir = Path(manifest["model_dir"])
    results = []

    for request in manifest["requests"]:
        seed = int(settings["seed"])
        torch.manual_seed(seed)
        torch.cuda.manual_seed_all(seed)
        values, sample_rate = sf.read(request["input_path"], dtype="float32", always_2d=False)
        if values.ndim != 1:
            raise RuntimeError(f"backend input is not mono: {request['input_path']}")
        started = time.perf_counter()
        output, output_rate = enhance(
            dwav=torch.from_numpy(np.ascontiguousarray(values)),
            sr=sample_rate,
            device=device,
            nfe=settings["nfe"],
            solver=settings["solver"],
            lambd=settings["lambd"],
            tau=settings["tau"],
            run_dir=model_dir,
        )
        elapsed = time.perf_counter() - started
        output_values = output.detach().cpu().numpy().astype(np.float32, copy=False)
        finite_before_write = bool(np.isfinite(output_values).all())
        output_path = Path(request["output_path"])
        output_path.parent.mkdir(parents=True, exist_ok=True)
        sf.write(output_path, output_values, output_rate, subtype="PCM_24")
        results.append({
            "id": request["id"],
            "request_kind": request["kind"],
            "context_samples": request.get("context_samples"),
            "deterministic_seed": seed,
            "input_sample_count": int(values.shape[0]),
            "model_output_sample_count": int(output_values.shape[0]),
            "output_sample_rate": int(output_rate),
            "model_output_finite": finite_before_write,
            "elapsed_seconds": elapsed,
        })
        del output, output_values
        torch.cuda.empty_cache()

    report = {
        "status": "complete",
        "implementation_commit": actual_commit,
        "cuda": {
            "torch_version": torch.__version__,
            "cuda_runtime": torch.version.cuda,
            "device_name": torch.cuda.get_device_name(0),
            "device_capability": list(torch.cuda.get_device_capability(0)),
        },
        "aws_environment_keys": [],
        "requests": results,
    }
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(report, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args()
    try:
        run(args.manifest, args.report)
        return 0
    except Exception as error:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps({"status": "blocked", "error": repr(error)}, indent=2) + "\n")
        raise


if __name__ == "__main__":
    raise SystemExit(main())
