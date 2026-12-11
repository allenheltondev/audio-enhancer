from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import subprocess
import sys
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf

from .gate_core import (
    GateViolation,
    assess_alignment,
    assert_chunk_plan,
    plan_chunks,
    sha256_file,
    trim_context,
    validate_audio,
)

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CONFIG = Path(__file__).with_name("config.json")
AWS_PREFIXES = ("AWS_", "AMAZON_")


def _download(url: str, target: Path, sha256: str, size: int) -> None:
    if target.exists() and target.stat().st_size == size and sha256_file(target) == sha256:
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_suffix(target.suffix + ".partial")
    with urllib.request.urlopen(url) as response, temporary.open("wb") as stream:
        shutil.copyfileobj(response, stream)
    if temporary.stat().st_size != size or sha256_file(temporary) != sha256:
        temporary.unlink(missing_ok=True)
        raise RuntimeError(f"checksum or size mismatch while acquiring {url}")
    temporary.replace(target)


def _prepare(config: dict[str, Any], cache: Path) -> tuple[Path, Path, dict[str, Path]]:
    source_dir = cache / "source"
    commit = config["implementation"]["commit"]
    if not source_dir.exists():
        subprocess.run(["git", "clone", config["implementation"]["repository"], str(source_dir)], check=True)
    subprocess.run(["git", "fetch", "origin", commit, "--depth", "1"], cwd=source_dir, check=True)
    subprocess.run(["git", "checkout", "--detach", commit], cwd=source_dir, check=True)
    actual = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source_dir, text=True).strip()
    if actual != commit:
        raise RuntimeError(f"source pin mismatch: {actual} != {commit}")

    model_dir = cache / "model" / config["model"]["run_name"]
    model_base = "https://huggingface.co/ResembleAI/resemble-enhance/resolve/main/enhancer_stage2"
    for item in config["model"]["files"]:
        _download(f"{model_base}/{item['path']}?download=true", model_dir / item["path"], item["sha256"], item["size"])
    fixtures: dict[str, Path] = {}
    for fixture in config["fixtures"]:
        path = cache / "fixtures" / f"{fixture['id']}.wav"
        _download(fixture["url"], path, fixture["sha256"], fixture["size"])
        fixtures[fixture["id"]] = path
    return source_dir, model_dir, fixtures


def _write_manifest(
    config: dict[str, Any], source_dir: Path, model_dir: Path, fixtures: dict[str, Path], work: Path
) -> tuple[Path, list[dict[str, Any]], dict[str, np.ndarray]]:
    requests: list[dict[str, Any]] = []
    cases: dict[str, np.ndarray] = {}
    ordinal = 0
    contexts = config["audio"]["context_sweep_samples"]
    if config["audio"]["selected_context_samples"] not in contexts:
        raise RuntimeError("selected context must be included in context_sweep_samples")
    for fixture in config["fixtures"]:
        case_id = fixture["id"]
        values, sample_rate = sf.read(fixtures[case_id], dtype="float32", always_2d=False)
        validate_audio(values, sample_rate, 1 if values.ndim == 1 else values.shape[1], values.shape[0], case_id)
        case = np.ascontiguousarray(values, dtype=np.float32)
        cases[case_id] = case

        unchunked_id = f"{case_id}-unchunked"
        unchunked_output = work / "unchunked" / f"{case_id}-enhanced.wav"
        requests.append({
            "id": unchunked_id, "kind": "unchunked", "case_id": case_id,
            "case_subtype": fixture["subtype"], "ordinal": ordinal,
            "core_start": 0, "core_end": case.shape[0], "request_start": 0,
            "request_end": case.shape[0], "left_context": 0, "right_context": 0,
            "context_samples": None, "input_path": str(fixtures[case_id]),
            "output_path": str(unchunked_output),
        })
        ordinal += 1

        for context in contexts:
            chunks = plan_chunks(case.shape[0], config["audio"]["core_samples"], context)
            assert_chunk_plan(chunks, case.shape[0])
            for index, chunk in enumerate(chunks):
                request_id = f"{case_id}-context-{context}-chunk-{index}"
                input_path = work / "requests" / f"{request_id}-input.wav"
                output_path = work / "requests" / f"{request_id}-output.wav"
                input_path.parent.mkdir(parents=True, exist_ok=True)
                sf.write(input_path, case[chunk["request_start"] : chunk["request_end"]], sample_rate, subtype="PCM_24")
                requests.append({
                    "id": request_id, "kind": "chunk", "case_id": case_id,
                    "case_subtype": fixture["subtype"], "ordinal": ordinal,
                    "context_samples": context, **chunk,
                    "input_path": str(input_path), "output_path": str(output_path),
                })
                ordinal += 1

    manifest = {
        "implementation_commit": config["implementation"]["commit"],
        "source_dir": str(source_dir),
        "model_dir": str(model_dir),
        "inference": config["inference"],
        "requests": requests,
    }
    path = work / "backend-manifest.json"
    path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return path, requests, cases


def _isolated_environment() -> tuple[dict[str, str], list[str]]:
    removed = sorted(key for key in os.environ if key.startswith(AWS_PREFIXES))
    environment = {key: value for key, value in os.environ.items() if not key.startswith(AWS_PREFIXES)}
    environment["AWS_EC2_METADATA_DISABLED"] = "true"
    # The backend rejects AWS-prefixed variables, including the safety variable above.
    environment.pop("AWS_EC2_METADATA_DISABLED", None)
    return environment, removed


def _evaluate(
    config: dict[str, Any], requests: list[dict[str, Any]], cases: dict[str, np.ndarray], backend: dict[str, Any], work: Path
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]], list[str], list[str]]:
    backend_by_id = {item["id"]: item for item in backend["requests"]}
    outputs: dict[str, np.ndarray] = {}
    results: list[dict[str, Any]] = []
    failures: list[str] = []
    indeterminate: list[str] = []
    for request in requests:
        backend_item = backend_by_id[request["id"]]
        output_info = sf.info(request["output_path"])
        output, sample_rate = sf.read(request["output_path"], dtype="float32", always_2d=False)
        expected_request = request["request_end"] - request["request_start"]
        checks = {
            "sample_count": int(output.shape[0]), "expected_sample_count": expected_request,
            "channels": output_info.channels, "sample_rate": int(sample_rate),
            "finite": bool(np.isfinite(output).all()), "wav_subtype": output_info.subtype,
        }
        try:
            checks = validate_audio(output, sample_rate, output_info.channels, expected_request, request["id"])
            checks["wav_subtype"] = output_info.subtype
            if output_info.subtype != "PCM_24":
                raise GateViolation("output_bit_depth_format_drift")
            if backend_item["model_output_sample_count"] != expected_request:
                raise GateViolation("raw model output padded or truncated")
            if not backend_item["model_output_finite"]:
                raise GateViolation("raw model output contains non-finite samples")
            outputs[request["id"]] = output
            outcome, reason = "PASS", None
        except GateViolation as error:
            outcome, reason = "FAIL", str(error)
            failures.append(f"{request['id']}: {error}")
        results.append({
            **{key: request[key] for key in (
                "id", "kind", "case_id", "case_subtype", "context_samples", "core_start", "core_end",
                "request_start", "request_end", "left_context", "right_context"
            )},
            "input_sha256": sha256_file(Path(request["input_path"])),
            "output_sha256": sha256_file(Path(request["output_path"])),
            "backend": backend_item, "output_validation": checks, "outcome": outcome, "reason": reason,
        })

    controls: list[dict[str, Any]] = []
    sweeps: list[dict[str, Any]] = []
    selected_context = config["audio"]["selected_context_samples"]
    for case_id, raw in cases.items():
        control_id = f"{case_id}-unchunked"
        if control_id not in outputs:
            failures.append(f"{case_id}: unchunked control failed structural validation")
            continue
        control = outputs[control_id]
        controls.append({
            "case_id": case_id,
            "input_sample_count": int(raw.shape[0]),
            "output_sample_count": int(control.shape[0]),
            "input_sha256": next(item["input_sha256"] for item in results if item["id"] == control_id),
            "output_sha256": next(item["output_sha256"] for item in results if item["id"] == control_id),
            "raw_vs_unchunked_enhanced_diagnostic": assess_alignment(raw, control, config["alignment"]),
        })
        for context in config["audio"]["context_sweep_samples"]:
            chunks = sorted(
                (request for request in requests if request["case_id"] == case_id and request["kind"] == "chunk" and request["context_samples"] == context),
                key=lambda item: item["core_start"],
            )
            missing = [request["id"] for request in chunks if request["id"] not in outputs]
            if missing:
                failures.append(f"{case_id} context {context}: structurally invalid chunks: {', '.join(missing)}")
                continue
            retained = [
                trim_context(
                    outputs[request["id"]], request["left_context"], request["right_context"],
                    request["core_end"] - request["core_start"],
                ) for request in chunks
            ]
            candidate = np.concatenate(retained)
            assembly_path = work / "assemblies" / f"{case_id}-context-{context}-enhanced.wav"
            assembly_path.parent.mkdir(parents=True, exist_ok=True)
            sf.write(assembly_path, candidate, 44100, subtype="PCM_24")
            info = sf.info(assembly_path)
            candidate, rate = sf.read(assembly_path, dtype="float32", always_2d=False)
            validation = {
                "sample_count": int(candidate.shape[0]), "expected_sample_count": int(raw.shape[0]),
                "channels": info.channels, "sample_rate": int(rate), "finite": bool(np.isfinite(candidate).all()),
                "wav_subtype": info.subtype,
            }
            try:
                validation = validate_audio(candidate, rate, info.channels, raw.shape[0], f"{case_id} context {context} assembly")
                validation["wav_subtype"] = info.subtype
                if info.subtype != "PCM_24":
                    raise GateViolation("final_output_bit_depth_format_drift")
            except GateViolation as error:
                failures.append(f"{case_id} context {context} assembly: {error}")
                validation = {**validation, "failures": [str(error)]}
            comparison = assess_alignment(control, candidate, config["alignment"])
            sweep = {
                "case_id": case_id, "context_samples": context,
                "context_seconds": context / 44100, "selected_for_gate": context == selected_context,
                "core_sample_count": config["audio"]["core_samples"], "chunk_count": len(chunks),
                "core_ranges": [[item["core_start"], item["core_end"]] for item in chunks],
                "exact_core_coverage_sample_count": sum(item["core_end"] - item["core_start"] for item in chunks),
                "assembly_path": str(assembly_path), "assembly_sha256": sha256_file(assembly_path),
                "validation": validation, "chunked_vs_unchunked_enhanced": comparison,
            }
            sweeps.append(sweep)
            if context == selected_context:
                if comparison["classification"] == "FAIL":
                    failures.append(f"{case_id} selected context {context}: corroborated nonconstant timing")
                elif comparison["classification"] != "PASS":
                    indeterminate.append(f"{case_id} selected context {context}: alignment methods were not conclusive")
    return results, controls, sweeps, failures, indeterminate


def run(args: argparse.Namespace) -> int:
    config = json.loads(args.config.read_text(encoding="utf-8"))
    started = datetime.now(timezone.utc)
    run_id = started.strftime("%Y%m%dT%H%M%SZ")
    report: dict[str, Any] = {
        "schema_version": 2,
        "run_id": run_id,
        "gate": "local-GPU real-file Resemble Enhance alignment investigation",
        "requirements": ["6.5", "6.6", "6.7", "6.8"],
        "started_at": started.isoformat(),
        "status": "BLOCKED",
        "classification": "INDETERMINATE",
        "config": config,
        "host": {"platform": platform.platform(), "python": sys.version},
        "decision_basis": {
            "structural_invariants": "strict and always decisive",
            "raw_vs_enhanced": "diagnostic only because enhancement is nonlinear",
            "chunked_vs_unchunked_enhanced": "decisive timing/context comparison",
            "nonzero_lag_rule": "requires a prominent correlation peak and independent landmark corroboration",
        },
    }
    try:
        source_dir, model_dir, fixtures = _prepare(config, args.cache)
        report["artifacts"] = {
            "implementation_commit": config["implementation"]["commit"],
            "model_files": [{**item, "verified": True} for item in config["model"]["files"]],
            "fixtures": [{"id": item["id"], "sha256": item["sha256"], "verified": True} for item in config["fixtures"]],
        }
        if args.prepare_only:
            report["status"] = "PREPARED"
            return_code = 0
        else:
            args.work.mkdir(parents=True, exist_ok=True)
            manifest, requests, cases = _write_manifest(config, source_dir, model_dir, fixtures, args.work)
            backend_report_path = args.work / "backend-report.json"
            environment, removed = _isolated_environment()
            report["aws_isolation"] = {"removed_environment_keys": removed, "backend_received_aws_keys": []}
            if args.reuse_existing_inference:
                report["backend_process"] = {
                    "reused_existing_inference": True,
                    "reason": "classifier-only remediation; PCM outputs were produced by the immediately preceding pinned GPU run",
                    "backend_report_path": str(backend_report_path),
                }
                backend = json.loads(backend_report_path.read_text(encoding="utf-8"))
            else:
                command = [sys.executable, "-m", "tools.resemble_enhance_gate.backend", "--manifest", str(manifest), "--report", str(backend_report_path)]
                completed = subprocess.run(command, cwd=ROOT, env=environment, text=True, capture_output=True)
                report["backend_process"] = {"return_code": completed.returncode, "stdout": completed.stdout[-8000:], "stderr": completed.stderr[-8000:]}
                backend = json.loads(backend_report_path.read_text(encoding="utf-8"))
                if completed.returncode != 0:
                    raise RuntimeError(f"GPU backend unavailable: {backend.get('error', completed.stderr[-1000:])}")
            if backend.get("status") != "complete":
                raise RuntimeError(f"GPU backend evidence is incomplete: {backend.get('error', 'unknown error')}")
            results, controls, sweeps, failures, indeterminate = _evaluate(config, requests, cases, backend, args.work)
            report.update({
                "backend": backend, "requests": results, "unchunked_controls": controls,
                "context_sweep": sweeps, "failures": failures, "indeterminate_reasons": indeterminate,
            })
            if failures:
                report["status"] = "FAIL"
                report["classification"] = "GENUINE_MODEL_INCOMPATIBILITY_NO_GO"
                report["dependent_enhancement_tasks_may_proceed"] = False
                return_code = 1
            elif indeterminate:
                report["status"] = "BLOCKED"
                report["classification"] = "INDETERMINATE"
                report["dependent_enhancement_tasks_may_proceed"] = False
                return_code = 2
            else:
                report["status"] = "PASS"
                report["classification"] = "PASS"
                report["dependent_enhancement_tasks_may_proceed"] = True
                return_code = 0
    except Exception as error:
        report["status"] = "BLOCKED"
        report["classification"] = "INDETERMINATE"
        report["dependent_enhancement_tasks_may_proceed"] = False
        report["blocker"] = repr(error)
        return_code = 2
    finally:
        report["completed_at"] = datetime.now(timezone.utc).isoformat()
        serialized = json.dumps(report, indent=2, sort_keys=True) + "\n"
        args.evidence.parent.mkdir(parents=True, exist_ok=True)
        args.evidence.write_text(serialized, encoding="utf-8")
        snapshot = args.evidence.with_name(f"{run_id}.json")
        if snapshot != args.evidence:
            snapshot.write_text(serialized, encoding="utf-8")
        print(f"Resemble Enhance gate: {report['status']} ({report['classification']}); evidence: {args.evidence}; snapshot: {snapshot}")
    return return_code


def _reclassify_assessment(assessment: dict[str, Any], sample_count: int, config: dict[str, Any]) -> None:
    correlation = assessment["correlation"]
    local = correlation["local"]
    conclusive = [item["lag_samples"] for item in local if item["classification"] == "CONCLUSIVE_NONZERO"]
    span = max(conclusive) - min(conclusive) if len(conclusive) >= 2 else None
    failures = []
    if correlation["global"]["classification"] == "CONCLUSIVE_NONZERO":
        failures.append("equal_index_offset")
    if conclusive:
        failures.append("local_boundary_misalignment")
    if span is not None and span > config["max_local_drift_samples"]:
        failures.append("time_stretching")
    correlation["local_lag_span_samples"] = span
    correlation["failures"] = failures

    landmarks = assessment["landmarks"]
    hop = int(landmarks["hop_samples"])
    minimum = int(config.get("minimum_landmarks", 6))
    offsets = np.array([item["offset_samples"] for item in landmarks["matches"]], dtype=np.int64)
    boundaries = np.linspace(0, sample_count, config.get("local_windows", 5) + 1, dtype=np.int64)
    local_offsets = []
    for index, (start, end) in enumerate(zip(boundaries[:-1], boundaries[1:])):
        values = np.array([
            item["offset_samples"] for item in landmarks["matches"] if start <= item["reference_sample"] < end
        ], dtype=np.int64)
        local_offsets.append({
            "window": index, "start_sample": int(start), "end_sample": int(end),
            "matched_count": int(values.size),
            "median_offset_samples": float(np.median(values)) if values.size else None,
            "within_one_hop_ratio": float(np.mean(np.abs(values) <= hop)) if values.size else None,
        })
    medians = [item["median_offset_samples"] for item in local_offsets if item["matched_count"] >= minimum]
    local_span = max(medians) - min(medians) if len(medians) >= 2 else None
    median = float(np.median(offsets)) if offsets.size else 0.0
    sign_consistency = float(max(np.mean(offsets > 0), np.mean(offsets < 0))) if offsets.size else 0.0
    if offsets.size < minimum or landmarks["match_ratio"] < config.get("minimum_landmark_match_ratio", 0.5):
        landmark_class = "LOW_INFORMATION"
    elif abs(median) > 2 * hop and sign_consistency >= 0.75:
        landmark_class = "CONCLUSIVE_NONZERO"
    elif local_span is not None and local_span > 4 * hop:
        landmark_class = "CONCLUSIVE_NONCONSTANT"
    elif abs(median) <= hop and medians and all(abs(value) <= hop for value in medians):
        landmark_class = "EQUAL_INDEX_COMPATIBLE"
    else:
        landmark_class = "AMBIGUOUS"
    landmarks.update({
        "method": "spectral-flux onset landmarks with robust global and local medians",
        "classification": landmark_class,
        "within_one_hop_ratio": float(np.mean(np.abs(offsets) <= hop)) if offsets.size else 0.0,
        "local_offsets": local_offsets,
        "local_median_span_samples": local_span,
    })
    landmark_drift = landmark_class in ("CONCLUSIVE_NONZERO", "CONCLUSIVE_NONCONSTANT")
    if assessment.get("exact_pcm_identity"):
        assessment["classification"], assessment["confidence"] = "PASS", "EXACT_PCM_IDENTITY"
    elif failures and landmark_drift:
        assessment["classification"], assessment["confidence"] = "FAIL", "CORROBORATED_NONZERO_TIMING"
    elif correlation["global"]["classification"] == "EQUAL_INDEX_COMPATIBLE" and not failures and landmark_class == "EQUAL_INDEX_COMPATIBLE":
        assessment["classification"], assessment["confidence"] = "PASS", "TWO_METHOD_EQUAL_INDEX_COMPATIBILITY"
    else:
        assessment["classification"], assessment["confidence"] = "INDETERMINATE", "METHODS_AMBIGUOUS_OR_DISAGREE"


def reclassify_existing(args: argparse.Namespace) -> int:
    report = json.loads(args.evidence.read_text(encoding="utf-8"))
    prior_run_id = report.get("run_id")
    config = report["config"]
    for sweep in report["context_sweep"]:
        _reclassify_assessment(
            sweep["chunked_vs_unchunked_enhanced"], sweep["validation"]["expected_sample_count"], config["alignment"]
        )
    for control in report["unchunked_controls"]:
        _reclassify_assessment(
            control["raw_vs_unchunked_enhanced_diagnostic"], control["input_sample_count"], config["alignment"]
        )
    selected = [item for item in report["context_sweep"] if item["selected_for_gate"]]
    failures = [
        f"{item['case_id']} selected context {item['context_samples']}: corroborated nonconstant timing"
        for item in selected if item["chunked_vs_unchunked_enhanced"]["classification"] == "FAIL"
    ]
    indeterminate = [
        f"{item['case_id']} selected context {item['context_samples']}: alignment methods were not conclusive"
        for item in selected if item["chunked_vs_unchunked_enhanced"]["classification"] == "INDETERMINATE"
    ]
    now = datetime.now(timezone.utc)
    run_id = now.strftime("%Y%m%dT%H%M%SZ")
    report.update({
        "run_id": run_id, "reclassified_from_run_id": prior_run_id,
        "analysis_remediation": "Classifier-only replay over preserved scores and landmark matches; PCM, hashes, and GPU inference records unchanged.",
        "completed_at": now.isoformat(), "failures": failures, "indeterminate_reasons": indeterminate,
    })
    if failures:
        report.update({"status": "FAIL", "classification": "GENUINE_MODEL_INCOMPATIBILITY_NO_GO", "dependent_enhancement_tasks_may_proceed": False})
        return_code = 1
    elif indeterminate:
        report.update({"status": "BLOCKED", "classification": "INDETERMINATE", "dependent_enhancement_tasks_may_proceed": False})
        return_code = 2
    else:
        report.update({"status": "PASS", "classification": "PASS", "dependent_enhancement_tasks_may_proceed": True})
        return_code = 0
    serialized = json.dumps(report, indent=2, sort_keys=True) + "\n"
    args.evidence.write_text(serialized, encoding="utf-8")
    snapshot = args.evidence.with_name(f"{run_id}.json")
    snapshot.write_text(serialized, encoding="utf-8")
    print(f"Resemble Enhance gate reclassification: {report['status']}; evidence: {args.evidence}; snapshot: {snapshot}")
    return return_code


def main() -> int:
    parser = argparse.ArgumentParser(description="Run the local-GPU real-file Resemble Enhance go/no-go gate")
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    parser.add_argument("--cache", type=Path, default=ROOT / ".cache" / "resemble-enhance-gate")
    parser.add_argument("--work", type=Path, default=Path(__file__).with_name("work"))
    parser.add_argument("--evidence", type=Path, default=ROOT / "evidence" / "resemble-enhance-gate" / "latest.json")
    parser.add_argument("--prepare-only", action="store_true")
    parser.add_argument("--reuse-existing-inference", action="store_true", help="re-evaluate existing pinned GPU PCM outputs without rerunning the model")
    parser.add_argument("--reclassify-existing-evidence", action="store_true", help="replay decision logic over preserved measurements without reading PCM")
    args = parser.parse_args()
    return reclassify_existing(args) if args.reclassify_existing_evidence else run(args)


if __name__ == "__main__":
    raise SystemExit(main())

