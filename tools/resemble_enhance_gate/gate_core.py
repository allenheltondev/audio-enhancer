from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

import numpy as np


class GateViolation(ValueError):
    """A design-killing gate invariant was violated."""


def sha256_file(path: Path, block_size: int = 1024 * 1024) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while block := stream.read(block_size):
            digest.update(block)
    return digest.hexdigest()


def plan_chunks(sample_count: int, core_samples: int, context_samples: int) -> list[dict[str, int]]:
    if sample_count <= 0 or core_samples <= 0 or context_samples < 0:
        raise ValueError("sample_count/core_samples must be positive and context_samples nonnegative")
    chunks: list[dict[str, int]] = []
    for core_start in range(0, sample_count, core_samples):
        core_end = min(sample_count, core_start + core_samples)
        request_start = max(0, core_start - context_samples)
        request_end = min(sample_count, core_end + context_samples)
        chunks.append({
            "core_start": core_start,
            "core_end": core_end,
            "request_start": request_start,
            "request_end": request_end,
            "left_context": core_start - request_start,
            "right_context": request_end - core_end,
        })
    return chunks


def assert_chunk_plan(chunks: list[dict[str, int]], sample_count: int) -> None:
    cursor = 0
    for chunk in chunks:
        if chunk["core_start"] != cursor or chunk["core_end"] <= cursor:
            raise GateViolation("core ranges do not exactly and monotonically cover input")
        expected = chunk["core_end"] - chunk["core_start"] + chunk["left_context"] + chunk["right_context"]
        actual = chunk["request_end"] - chunk["request_start"]
        if actual != expected:
            raise GateViolation("core-plus-context accounting mismatch")
        cursor = chunk["core_end"]
    if cursor != sample_count:
        raise GateViolation("core ranges do not cover the final input sample")


def validate_audio(samples: np.ndarray, sample_rate: int, channels: int, expected_count: int, label: str) -> dict[str, Any]:
    checks = {
        "sample_count": int(samples.shape[0]),
        "expected_sample_count": int(expected_count),
        "channels": int(channels),
        "sample_rate": int(sample_rate),
        "finite": bool(np.isfinite(samples).all()),
    }
    failures = []
    if checks["sample_count"] != expected_count:
        failures.append("padding_or_truncation")
    if channels != 1:
        failures.append("channel_format_drift")
    if sample_rate != 44100:
        failures.append("sample_rate_format_drift")
    if not checks["finite"]:
        failures.append("non_finite_samples")
    checks["failures"] = failures
    if failures:
        raise GateViolation(f"{label}: {', '.join(failures)}")
    return checks


def _smoothed_envelope(samples: np.ndarray, width: int) -> np.ndarray:
    from scipy.signal import fftconvolve

    values = np.asarray(samples, dtype=np.float64)
    if width <= 0 or values.size < width:
        raise ValueError("envelope width must fit the signal")
    power = np.square(values)
    kernel = np.full(width, 1.0 / width, dtype=np.float64)
    return np.sqrt(np.maximum(fftconvolve(power, kernel, mode="same"), 0.0))


def estimate_lag(
    reference: np.ndarray,
    candidate: np.ndarray,
    max_lag: int,
    envelope_samples: int,
    score_tolerance: float = 0.002,
    min_correlation: float = 0.8,
    min_score_gain: float = 0.002,
    prominence_radius: int = 20,
) -> dict[str, Any]:
    """Estimate delay, but distinguish a real peak from an arbitrary argmax on a flat plateau."""
    from scipy.signal import correlate

    if reference.shape != candidate.shape or reference.ndim != 1:
        raise ValueError("alignment inputs must be equal-length one-dimensional arrays")
    x = _smoothed_envelope(reference, envelope_samples)
    y = _smoothed_envelope(candidate, envelope_samples)
    raw = correlate(y, x, mode="full", method="fft")
    center = x.size - 1
    scores: list[tuple[float, int]] = []
    for lag in range(-max_lag, max_lag + 1):
        if lag < 0:
            xa, ya = x[-lag:], y[:lag]
        elif lag > 0:
            xa, ya = x[:-lag], y[lag:]
        else:
            xa, ya = x, y
        count = xa.size
        sum_x, sum_y = float(xa.sum()), float(ya.sum())
        variance_x = float(np.dot(xa, xa) - sum_x * sum_x / count)
        variance_y = float(np.dot(ya, ya) - sum_y * sum_y / count)
        covariance = float(raw[center + lag] - sum_x * sum_y / count)
        denominator = np.sqrt(max(variance_x, 0.0) * max(variance_y, 0.0))
        scores.append((covariance / denominator if denominator else -1.0, lag))
    best_score, best_lag = max(scores, key=lambda pair: (pair[0], -abs(pair[1]), -pair[1]))
    zero_score = next(score for score, lag in scores if lag == 0)
    confidence_lags = [lag for score, lag in scores if best_score - score <= score_tolerance]
    outside_peak = [score for score, lag in scores if abs(lag - best_lag) > prominence_radius]
    prominence = best_score - max(outside_peak) if outside_peak else 0.0
    gain = best_score - zero_score
    if best_score < min_correlation:
        classification = "LOW_INFORMATION"
    elif 0 in confidence_lags:
        classification = "EQUAL_INDEX_COMPATIBLE"
    elif gain >= min_score_gain and prominence > 0.0:
        classification = "CONCLUSIVE_NONZERO"
    else:
        classification = "AMBIGUOUS"
    return {
        "lag_samples": best_lag,
        "correlation": best_score,
        "zero_lag_correlation": zero_score,
        "score_gain_over_zero": gain,
        "peak_prominence_outside_radius": prominence,
        "confidence_score_delta": score_tolerance,
        "confidence_lag_min": min(confidence_lags),
        "confidence_lag_max": max(confidence_lags),
        "zero_lag_in_confidence_set": 0 in confidence_lags,
        "classification": classification,
    }


def _lag_kwargs(config: dict[str, Any]) -> dict[str, Any]:
    return {
        "score_tolerance": config.get("confidence_score_delta", 0.002),
        "min_correlation": config.get("min_correlation", 0.8),
        "min_score_gain": config.get("min_conclusive_score_gain", 0.002),
        "prominence_radius": config.get("prominence_radius_samples", 20),
    }


def alignment_evidence(reference: np.ndarray, candidate: np.ndarray, config: dict[str, Any]) -> dict[str, Any]:
    global_result = estimate_lag(
        reference, candidate, config["max_search_samples"], config["envelope_samples"], **_lag_kwargs(config)
    )
    local_results = []
    boundaries = np.linspace(0, reference.size, config["local_windows"] + 1, dtype=np.int64)
    for index, (start, end) in enumerate(zip(boundaries[:-1], boundaries[1:])):
        result = estimate_lag(
            reference[start:end], candidate[start:end],
            min(config["max_search_samples"], (end - start) // 4),
            min(config["envelope_samples"], max(1, (end - start) // 8)),
            **_lag_kwargs(config),
        )
        result.update({"window": index, "start_sample": int(start), "end_sample": int(end)})
        local_results.append(result)
    conclusive_lags = [
        item["lag_samples"] for item in local_results
        if item["classification"] == "CONCLUSIVE_NONZERO"
    ]
    drift = max(conclusive_lags) - min(conclusive_lags) if len(conclusive_lags) >= 2 else None
    failures = []
    if global_result["classification"] == "CONCLUSIVE_NONZERO":
        failures.append("equal_index_offset")
    if any(item["classification"] == "CONCLUSIVE_NONZERO" for item in local_results):
        failures.append("local_boundary_misalignment")
    if drift is not None and drift > config["max_local_drift_samples"]:
        failures.append("time_stretching")
    return {
        "method": "sample-resolution normalized RMS-envelope cross-correlation with peak confidence plateau",
        "global": global_result,
        "local": local_results,
        "local_lag_span_samples": drift,
        "failures": failures,
    }


def landmark_evidence(reference: np.ndarray, candidate: np.ndarray, config: dict[str, Any]) -> dict[str, Any]:
    """Independently compare spectral-flux onset landmarks at fixed frame resolution."""
    from scipy.signal import find_peaks

    frame = int(config.get("landmark_frame_samples", 1024))
    hop = int(config.get("landmark_hop_samples", 110))
    minimum = int(config.get("minimum_landmarks", 6))
    if reference.shape != candidate.shape or reference.ndim != 1 or reference.size < frame:
        raise ValueError("landmark inputs must be equal, one-dimensional, and at least one frame")

    def landmarks(values: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        frames = np.lib.stride_tricks.sliding_window_view(values.astype(np.float64), frame)[::hop]
        spectrum = np.log1p(np.abs(np.fft.rfft(frames * np.hanning(frame), axis=1)))
        flux = np.concatenate(([0.0], np.maximum(np.diff(spectrum, axis=0), 0.0).mean(axis=1)))
        distance = max(1, int(config.get("landmark_min_separation_samples", 1764)) // hop)
        floor = float(np.quantile(flux, config.get("landmark_flux_quantile", 0.65)))
        peaks, properties = find_peaks(flux, height=floor, distance=distance, prominence=max(np.std(flux) * 0.1, 1e-12))
        return peaks * hop + frame // 2, properties.get("prominences", np.zeros(peaks.size))

    ref, ref_prominence = landmarks(reference)
    cand, cand_prominence = landmarks(candidate)
    search = int(config["max_search_samples"])
    used: set[int] = set()
    matches: list[dict[str, Any]] = []
    for ref_index in np.argsort(ref_prominence)[::-1]:
        choices = np.flatnonzero(np.abs(cand - ref[ref_index]) <= search)
        choices = np.array([index for index in choices if int(index) not in used], dtype=np.int64)
        if not choices.size:
            continue
        selected = int(choices[np.argmin(np.abs(cand[choices] - ref[ref_index]))])
        used.add(selected)
        matches.append({
            "reference_sample": int(ref[ref_index]),
            "candidate_sample": int(cand[selected]),
            "offset_samples": int(cand[selected] - ref[ref_index]),
            "reference_prominence": float(ref_prominence[ref_index]),
            "candidate_prominence": float(cand_prominence[selected]),
        })
    offsets = np.array([item["offset_samples"] for item in matches], dtype=np.int64)
    match_ratio = len(matches) / max(1, min(ref.size, cand.size))
    if offsets.size:
        median = float(np.median(offsets))
        p90 = float(np.quantile(np.abs(offsets), 0.9))
        sign_consistency = float(max(np.mean(offsets > 0), np.mean(offsets < 0)))
        within_one_hop = float(np.mean(np.abs(offsets) <= hop))
    else:
        median, p90, sign_consistency, within_one_hop = 0.0, float("inf"), 0.0, 0.0
    boundaries = np.linspace(0, reference.size, config.get("local_windows", 5) + 1, dtype=np.int64)
    local_offsets = []
    for index, (start, end) in enumerate(zip(boundaries[:-1], boundaries[1:])):
        values = np.array([
            item["offset_samples"] for item in matches if start <= item["reference_sample"] < end
        ], dtype=np.int64)
        local_offsets.append({
            "window": index, "start_sample": int(start), "end_sample": int(end),
            "matched_count": int(values.size),
            "median_offset_samples": float(np.median(values)) if values.size else None,
            "within_one_hop_ratio": float(np.mean(np.abs(values) <= hop)) if values.size else None,
        })
    usable_local_medians = [
        item["median_offset_samples"] for item in local_offsets if item["matched_count"] >= minimum
    ]
    local_span = max(usable_local_medians) - min(usable_local_medians) if len(usable_local_medians) >= 2 else None
    local_supports_zero = bool(usable_local_medians) and all(abs(value) <= hop for value in usable_local_medians)
    if offsets.size < minimum or match_ratio < config.get("minimum_landmark_match_ratio", 0.5):
        classification = "LOW_INFORMATION"
    elif abs(median) > 2 * hop and sign_consistency >= 0.75:
        classification = "CONCLUSIVE_NONZERO"
    elif local_span is not None and local_span > 4 * hop:
        classification = "CONCLUSIVE_NONCONSTANT"
    elif abs(median) <= hop and local_supports_zero:
        classification = "EQUAL_INDEX_COMPATIBLE"
    else:
        classification = "AMBIGUOUS"
    return {
        "method": "spectral-flux onset landmarks with robust global and local medians",
        "frame_samples": frame,
        "hop_samples": hop,
        "reference_landmark_count": int(ref.size),
        "candidate_landmark_count": int(cand.size),
        "matched_count": len(matches),
        "match_ratio": match_ratio,
        "median_offset_samples": median,
        "p90_absolute_offset_samples": p90 if np.isfinite(p90) else None,
        "within_one_hop_ratio": within_one_hop,
        "offset_sign_consistency": sign_consistency,
        "local_offsets": local_offsets,
        "local_median_span_samples": local_span,
        "mean_reference_prominence": float(ref_prominence.mean()) if ref_prominence.size else 0.0,
        "classification": classification,
        "matches": sorted(matches, key=lambda item: item["reference_sample"]),
    }


def assess_alignment(reference: np.ndarray, candidate: np.ndarray, config: dict[str, Any]) -> dict[str, Any]:
    correlation = alignment_evidence(reference, candidate, config)
    landmarks = landmark_evidence(reference, candidate, config)
    landmark_drift = landmarks["classification"] in ("CONCLUSIVE_NONZERO", "CONCLUSIVE_NONCONSTANT")
    corroborated_drift = bool(correlation["failures"]) and landmark_drift
    correlation_supports_zero = correlation["global"]["classification"] == "EQUAL_INDEX_COMPATIBLE" and not correlation["failures"]
    if np.array_equal(reference, candidate):
        classification, confidence = "PASS", "EXACT_PCM_IDENTITY"
    elif corroborated_drift:
        classification, confidence = "FAIL", "CORROBORATED_NONZERO_TIMING"
    elif correlation_supports_zero and landmarks["classification"] == "EQUAL_INDEX_COMPATIBLE":
        classification, confidence = "PASS", "TWO_METHOD_EQUAL_INDEX_COMPATIBILITY"
    else:
        classification, confidence = "INDETERMINATE", "METHODS_AMBIGUOUS_OR_DISAGREE"
    difference = candidate.astype(np.float64) - reference.astype(np.float64)
    return {
        "classification": classification,
        "confidence": confidence,
        "exact_pcm_identity": bool(np.array_equal(reference, candidate)),
        "difference_rms": float(np.sqrt(np.mean(np.square(difference)))),
        "difference_peak": float(np.max(np.abs(difference))),
        "correlation": correlation,
        "landmarks": landmarks,
    }


def trim_context(samples: np.ndarray, left_context: int, right_context: int, expected_core: int) -> np.ndarray:
    end = samples.shape[0] - right_context if right_context else samples.shape[0]
    retained = samples[left_context:end]
    if retained.shape[0] != expected_core:
        raise GateViolation("declared context trim did not yield exact core Sample_Count")
    return retained
