"""Strict endpoint contract tests. Validates Requirements 6.5 and 6.9."""
from __future__ import annotations

import copy
import random
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parents[1] / "enhancement_endpoint"))
from contract import (  # noqa: E402
    CONTEXT_SAMPLES,
    CORE_SAMPLES,
    ContractViolation,
    parse_manifest,
    validate_audio,
)


def manifest(core: int = CORE_SAMPLES, left: int = CONTEXT_SAMPLES, right: int = CONTEXT_SAMPLES):
    request_start = 10_000
    core_start = request_start + left
    request_end = core_start + core + right
    return {
        "schemaVersion": "studio-enhancement-chunk-request-v1",
        "requestId": "job:chunk-1",
        "input": {
            "s3Uri": "s3://studio-media-sandbox-123-us-east-1/enhanced/requests/chunk.wav",
            "sha256": "a" * 64,
            "sampleCount": core + left + right,
            "sampleRate": 44100,
            "channels": 1,
            "bitDepth": 24,
        },
        "requestRange": {"startSample": request_start, "endSample": request_end},
        "coreRange": {"startSample": core_start, "endSample": core_start + core},
        "context": {"leftSamples": left, "rightSamples": right},
        "processingProfile": {
            "version": "resemble-gate-v2-5s-context",
            "coreSamples": CORE_SAMPLES,
            "contextSamples": CONTEXT_SAMPLES,
        },
    }


class EndpointContractTests(unittest.TestCase):
    def test_accepts_full_and_boundary_truncated_five_second_contexts(self):
        for left, right in ((CONTEXT_SAMPLES, CONTEXT_SAMPLES), (0, CONTEXT_SAMPLES), (CONTEXT_SAMPLES, 0)):
            parsed = parse_manifest(manifest(left=left, right=right))
            self.assertEqual(CORE_SAMPLES + left + right, parsed.sample_count)

    def test_rejects_count_mismatch_instead_of_padding_or_truncating(self):
        value = manifest()
        value["input"]["sampleCount"] += 1
        with self.assertRaisesRegex(ContractViolation, "sample count"):
            parse_manifest(value)

    def test_rejects_format_drift_and_non_finite_output(self):
        samples = np.zeros(100, dtype=np.float32)
        for rate, channels in ((48000, 1), (44100, 2)):
            with self.assertRaises(ContractViolation):
                validate_audio(samples, rate, channels, 100, "output")
        samples[50] = np.nan
        with self.assertRaisesRegex(ContractViolation, "non-finite"):
            validate_audio(samples, 44100, 1, 100, "output")

    def test_rejects_unknown_fields_and_untrusted_profile(self):
        for mutate in (
            lambda value: value.update({"extra": True}),
            lambda value: value["processingProfile"].update({"contextSamples": 22050}),
            lambda value: value["input"].update({"sampleRate": 48000}),
        ):
            value = manifest()
            mutate(value)
            with self.assertRaises(ContractViolation):
                parse_manifest(value)

    def test_generated_valid_ranges_preserve_exact_count_accounting(self):
        # Deterministic generative coverage of the universal range-accounting invariant.
        randomizer = random.Random(20250218)
        for _ in range(250):
            core = randomizer.randint(1, CORE_SAMPLES)
            left = randomizer.randint(0, CONTEXT_SAMPLES)
            right = randomizer.randint(0, CONTEXT_SAMPLES)
            value = parse_manifest(manifest(core, left, right))
            self.assertEqual(value.request_end - value.request_start, value.sample_count)
            self.assertEqual(value.core_start - value.request_start, value.left_context)
            self.assertEqual(value.request_end - value.core_end, value.right_context)

    def test_every_single_sample_count_mutation_is_rejected(self):
        randomizer = random.Random(6_005)
        for _ in range(100):
            value = manifest(
                randomizer.randint(1, CORE_SAMPLES),
                randomizer.randint(0, CONTEXT_SAMPLES),
                randomizer.randint(0, CONTEXT_SAMPLES),
            )
            value["input"]["sampleCount"] += randomizer.choice((-1, 1))
            with self.assertRaises(ContractViolation):
                parse_manifest(value)


if __name__ == "__main__":
    unittest.main()
