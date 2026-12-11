from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse

import numpy as np

SAMPLE_RATE = 44_100
CORE_SAMPLES = 88_200
CONTEXT_SAMPLES = 220_500
PROFILE_VERSION = "resemble-gate-v2-5s-context"
SCHEMA_VERSION = "studio-enhancement-chunk-request-v1"
SHA256 = re.compile(r"^[0-9a-f]{64}$")
REQUEST_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")


class ContractViolation(ValueError):
    """The request or model output violated a non-repairable media invariant."""


@dataclass(frozen=True)
class ChunkRequest:
    request_id: str
    bucket: str
    key: str
    input_sha256: str
    sample_count: int
    core_start: int
    core_end: int
    request_start: int
    request_end: int
    left_context: int
    right_context: int


def _object(value: Any, name: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ContractViolation(f"{name} must be an object")
    return value


def _integer(value: Any, name: str, minimum: int = 0) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise ContractViolation(f"{name} must be an integer >= {minimum}")
    return value


def parse_manifest(value: Any) -> ChunkRequest:
    root = _object(value, "manifest")
    allowed = {"schemaVersion", "requestId", "input", "requestRange", "coreRange", "context", "processingProfile"}
    if set(root) != allowed:
        raise ContractViolation("manifest fields must exactly match the v1 schema")
    if root["schemaVersion"] != SCHEMA_VERSION:
        raise ContractViolation("unsupported schemaVersion")
    request_id = root["requestId"]
    if not isinstance(request_id, str) or not REQUEST_ID.fullmatch(request_id):
        raise ContractViolation("invalid requestId")

    media = _object(root["input"], "input")
    if set(media) != {"s3Uri", "sha256", "sampleCount", "sampleRate", "channels", "bitDepth"}:
        raise ContractViolation("input fields must exactly match the v1 schema")
    if media["sampleRate"] != SAMPLE_RATE or media["channels"] != 1 or media["bitDepth"] != 24:
        raise ContractViolation("input must be mono 44100 Hz PCM-24")
    sample_count = _integer(media["sampleCount"], "input.sampleCount", 1)
    checksum = media["sha256"]
    if not isinstance(checksum, str) or not SHA256.fullmatch(checksum):
        raise ContractViolation("input.sha256 must be lowercase SHA-256")
    uri = urlparse(media["s3Uri"] if isinstance(media["s3Uri"], str) else "")
    if uri.scheme != "s3" or not uri.netloc or not uri.path.lstrip("/"):
        raise ContractViolation("input.s3Uri must address an S3 object")

    request_range = _object(root["requestRange"], "requestRange")
    core_range = _object(root["coreRange"], "coreRange")
    context = _object(root["context"], "context")
    profile = _object(root["processingProfile"], "processingProfile")
    if set(request_range) != {"startSample", "endSample"} or set(core_range) != {"startSample", "endSample"}:
        raise ContractViolation("sample ranges must contain only startSample/endSample")
    if set(context) != {"leftSamples", "rightSamples"}:
        raise ContractViolation("context must contain only leftSamples/rightSamples")
    if profile != {"version": PROFILE_VERSION, "coreSamples": CORE_SAMPLES, "contextSamples": CONTEXT_SAMPLES}:
        raise ContractViolation("processing profile does not match the passing local gate")

    request_start = _integer(request_range["startSample"], "requestRange.startSample")
    request_end = _integer(request_range["endSample"], "requestRange.endSample", 1)
    core_start = _integer(core_range["startSample"], "coreRange.startSample")
    core_end = _integer(core_range["endSample"], "coreRange.endSample", 1)
    left = _integer(context["leftSamples"], "context.leftSamples")
    right = _integer(context["rightSamples"], "context.rightSamples")
    if not request_start <= core_start < core_end <= request_end:
        raise ContractViolation("core range must be nonempty and contained by request range")
    if core_end - core_start > CORE_SAMPLES or left > CONTEXT_SAMPLES or right > CONTEXT_SAMPLES:
        raise ContractViolation("core or context exceeds the passing local gate profile")
    if core_start - request_start != left or request_end - core_end != right:
        raise ContractViolation("declared context does not match sample ranges")
    if request_end - request_start != sample_count:
        raise ContractViolation("manifest sample count does not match request range")
    return ChunkRequest(request_id, uri.netloc, uri.path.lstrip("/"), checksum, sample_count,
                        core_start, core_end, request_start, request_end, left, right)


def validate_audio(samples: np.ndarray, sample_rate: int, channels: int, expected_count: int, label: str) -> None:
    if not isinstance(samples, np.ndarray) or samples.ndim != 1:
        raise ContractViolation(f"{label} must be one-dimensional mono audio")
    if sample_rate != SAMPLE_RATE or channels != 1:
        raise ContractViolation(f"{label} format drifted from mono 44100 Hz")
    if samples.shape[0] != expected_count:
        raise ContractViolation(f"{label} sample count mismatch; padding/truncation is forbidden")
    if not np.isfinite(samples).all():
        raise ContractViolation(f"{label} contains non-finite samples")


def sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()
