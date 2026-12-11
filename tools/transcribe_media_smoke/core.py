from __future__ import annotations

import hashlib
import math
import struct
from dataclasses import dataclass

SAMPLE_RATE = 44_100
CHANNELS = 1
BITS_PER_SAMPLE = 16
BLOCK_ALIGN = CHANNELS * BITS_PER_SAMPLE // 8
BYTE_RATE = SAMPLE_RATE * BLOCK_ALIGN
EVIDENCE_CLASSIFICATION = "NON_AUTHORITATIVE_FEASIBILITY_ONLY"


@dataclass(frozen=True)
class WavContract:
    channels: int
    sample_rate_hz: int
    bits_per_sample: int
    audio_format: int
    sample_count: int
    data_bytes: int


def build_contract_wav(duration_seconds: float = 2.0) -> bytes:
    """Hand-build a deterministic mono 44.1 kHz PCM-16 RIFF/WAVE."""
    if not math.isfinite(duration_seconds) or duration_seconds <= 0:
        raise ValueError("duration_seconds must be finite and positive")
    sample_count = round(duration_seconds * SAMPLE_RATE)
    if sample_count <= 0:
        raise ValueError("duration is shorter than one sample")

    pcm = bytearray(sample_count * BLOCK_ALIGN)
    for index in range(sample_count):
        time_seconds = index / SAMPLE_RATE
        envelope = min(1.0, index / 2_205, (sample_count - index) / 2_205)
        value = envelope * (
            0.22 * math.sin(2 * math.pi * 220 * time_seconds)
            + 0.11 * math.sin(2 * math.pi * 440 * time_seconds)
        )
        struct.pack_into("<h", pcm, index * BLOCK_ALIGN, round(value * 32_767))

    fmt = struct.pack(
        "<HHIIHH", 1, CHANNELS, SAMPLE_RATE, BYTE_RATE, BLOCK_ALIGN, BITS_PER_SAMPLE
    )
    riff_size = 4 + (8 + len(fmt)) + (8 + len(pcm))
    return b"RIFF" + struct.pack("<I", riff_size) + b"WAVEfmt " + struct.pack(
        "<I", len(fmt)
    ) + fmt + b"data" + struct.pack("<I", len(pcm)) + bytes(pcm)


def inspect_contract_wav(payload: bytes) -> WavContract:
    """Parse the canonical 44-byte RIFF header and enforce the smoke contract."""
    if len(payload) < 44:
        raise ValueError("WAV is shorter than the canonical header")
    if payload[0:4] != b"RIFF" or payload[8:12] != b"WAVE":
        raise ValueError("missing RIFF/WAVE signature")
    if struct.unpack_from("<I", payload, 4)[0] != len(payload) - 8:
        raise ValueError("RIFF length does not match payload")
    if payload[12:16] != b"fmt " or struct.unpack_from("<I", payload, 16)[0] != 16:
        raise ValueError("expected canonical PCM fmt chunk")

    audio_format, channels, rate, byte_rate, align, bits = struct.unpack_from(
        "<HHIIHH", payload, 20
    )
    if audio_format != 1:
        raise ValueError("WAV must use PCM integer format")
    if (channels, rate, bits) != (CHANNELS, SAMPLE_RATE, BITS_PER_SAMPLE):
        raise ValueError("WAV violates mono 44,100 Hz/16-bit contract")
    if byte_rate != BYTE_RATE or align != BLOCK_ALIGN:
        raise ValueError("WAV byte-rate or block-alignment mismatch")
    if payload[36:40] != b"data":
        raise ValueError("expected canonical data chunk")
    data_bytes = struct.unpack_from("<I", payload, 40)[0]
    if data_bytes != len(payload) - 44 or data_bytes % BLOCK_ALIGN:
        raise ValueError("WAV data length mismatch")
    return WavContract(
        channels=channels,
        sample_rate_hz=rate,
        bits_per_sample=bits,
        audio_format=audio_format,
        sample_count=data_bytes // BLOCK_ALIGN,
        data_bytes=data_bytes,
    )


def sha256_hex(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()
